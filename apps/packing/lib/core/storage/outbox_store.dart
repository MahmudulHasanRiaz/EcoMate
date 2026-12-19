// Outbox: durable queue of pending mutations (pack / hold / scan).
//
// Online-first rule (ARCHITECTURE.md §5.2, Boss 2026-12-13): every
// mutation is attempted online first; only a network failure stores
// it here, retried in `createdAt` order when connectivity returns. Entries are NEVER silently dropped:
// * a failed send increments `attempts` and records `lastError`;
// * after 5 attempts the entry is exhausted — automatic sync skips it,
//   but it stays in the database for manual retry;
// * only a confirmed send (`markDone`) deletes an entry.
//
// Two backends implement [OutboxBackend]: [DriftOutboxBackend] (the
// real one, SQLite via [AppDatabase]) and [InMemoryOutboxBackend]
// (web fallback + tests). The store itself does not know which it uses.
//
// Tenant scoping: every operation takes the active tenantId
// (organization id). Entries are partitioned by tenant — listing,
// syncing, completing or failing one tenant's entries can never touch
// another tenant's, so an org switch cannot leak or mis-sync pending
// mutations. Entries are kept across switch/sign-out and sync when
// the user returns to that tenant (never silently dropped).

import 'dart:convert';

import 'package:drift/drift.dart';
import 'package:flutter/foundation.dart' show kIsWeb;

import '../utils/connectivity.dart';
import '../utils/logger.dart';
import 'app_database.dart';

/// A sender error that must stop the sync run: the server rejected the
/// mutation permanently (e.g. a 400 validation error). Anything else
/// thrown by the sender is treated as retryable — the entry is marked
/// failed and the run continues with the next entry.
class OutboxFatalError implements Exception {
  const OutboxFatalError(this.message);

  final String message;

  @override
  String toString() => 'OutboxFatalError: $message';
}

/// Storage behind [OutboxStore]. [listPending] returns only entries
/// that still have retries left, oldest first.
abstract class OutboxBackend {
  /// Persists a fully-formed entry (id + tenantId assigned by the store).
  Future<void> insertEntry(OutboxEntry entry);

  Future<List<OutboxEntry>> listPending(String tenantId);

  Future<List<OutboxEntry>> listExhausted(String tenantId);

  Future<OutboxEntry?> getById(String tenantId, String id);

  Future<void> markDone(String tenantId, String id);

  Future<void> markFailed(String tenantId, String id, String error);

  /// Parks an entry: attempts = cap, [error] recorded. Used for
  /// terminal conflicts — removed from auto-replay, kept for a human
  /// retry/discard decision, never silently dropped.
  Future<void> markExhausted(String tenantId, String id, String error);

  /// Gives an exhausted entry its automatic retries back (manual
  /// retry). Clears the recorded error.
  Future<void> resetAttempts(String tenantId, String id);
}

/// Drift (SQLite) backend for [OutboxStore].
class DriftOutboxBackend implements OutboxBackend {
  DriftOutboxBackend(this._db);

  final AppDatabase _db;

  @override
  Future<void> insertEntry(OutboxEntry entry) =>
      _db.into(_db.outboxEntries).insert(entry.toCompanion(false));

  @override
  Future<List<OutboxEntry>> listPending(String tenantId) =>
      (_db.select(_db.outboxEntries)
            ..where(
              (t) =>
                  t.tenantId.equals(tenantId) &
                  t.attempts.isSmallerThanValue(OutboxStore.maxAttempts),
            )
            ..orderBy([(t) => OrderingTerm.asc(t.createdAt)]))
          .get();

  @override
  Future<List<OutboxEntry>> listExhausted(String tenantId) => (_db
          .select(_db.outboxEntries)
        ..where(
          (t) =>
              t.tenantId.equals(tenantId) &
              t.attempts.isBiggerOrEqualValue(OutboxStore.maxAttempts),
        )
        ..orderBy([(t) => OrderingTerm.asc(t.createdAt)]))
      .get();

  @override
  Future<OutboxEntry?> getById(String tenantId, String id) =>
      (_db.select(_db.outboxEntries)
            ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
          .getSingleOrNull();

  @override
  Future<void> markDone(String tenantId, String id) => (_db
          .delete(_db.outboxEntries)
        ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
      .go();

  @override
  Future<void> markFailed(String tenantId, String id, String error) async {
    final entry = await getById(tenantId, id);
    if (entry == null) {
      return;
    }
    await (_db.update(_db.outboxEntries)
          ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
        .write(
      OutboxEntriesCompanion(
        attempts: Value(entry.attempts + 1),
        lastError: Value(error),
      ),
    );
  }

  @override
  Future<void> markExhausted(String tenantId, String id, String error) =>
      (_db.update(_db.outboxEntries)
            ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
          .write(
        OutboxEntriesCompanion(
          attempts: const Value(OutboxStore.maxAttempts),
          lastError: Value(error),
        ),
      );

  @override
  Future<void> resetAttempts(String tenantId, String id) =>
      (_db.update(_db.outboxEntries)
            ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
          .write(
        const OutboxEntriesCompanion(
          attempts: Value(0),
          lastError: Value(null),
        ),
      );
}

/// In-memory backend: web fallback (no SQLite file on web) and tests.
class InMemoryOutboxBackend implements OutboxBackend {
  final Map<String, OutboxEntry> _entries = {};

  @override
  Future<void> insertEntry(OutboxEntry entry) async {
    _entries[entry.id] = entry;
  }

  @override
  Future<List<OutboxEntry>> listPending(String tenantId) async => _sorted(
        _entries.values.where(
          (e) => e.tenantId == tenantId && e.attempts < OutboxStore.maxAttempts,
        ),
      );

  @override
  Future<List<OutboxEntry>> listExhausted(String tenantId) async => _sorted(
        _entries.values.where(
          (e) =>
              e.tenantId == tenantId && e.attempts >= OutboxStore.maxAttempts,
        ),
      );

  @override
  Future<OutboxEntry?> getById(String tenantId, String id) async {
    final entry = _entries[id];
    return entry != null && entry.tenantId == tenantId ? entry : null;
  }

  @override
  Future<void> markDone(String tenantId, String id) async {
    if (_entries[id]?.tenantId == tenantId) {
      _entries.remove(id);
    }
  }

  @override
  Future<void> markFailed(String tenantId, String id, String error) async {
    final entry = _entries[id];
    if (entry == null || entry.tenantId != tenantId) {
      return;
    }
    _entries[id] = entry.copyWith(
      attempts: entry.attempts + 1,
      lastError: Value(error),
    );
  }

  @override
  Future<void> markExhausted(String tenantId, String id, String error) async {
    final entry = _entries[id];
    if (entry == null || entry.tenantId != tenantId) return;
    _entries[id] = entry.copyWith(
      attempts: OutboxStore.maxAttempts,
      lastError: Value(error),
    );
  }

  @override
  Future<void> resetAttempts(String tenantId, String id) async {
    final entry = _entries[id];
    if (entry == null || entry.tenantId != tenantId) return;
    _entries[id] = entry.copyWith(attempts: 0, lastError: const Value(null));
  }

  List<OutboxEntry> _sorted(Iterable<OutboxEntry> entries) {
    final list = entries.toList()
      ..sort((a, b) => a.createdAt.compareTo(b.createdAt));
    return list;
  }
}

class OutboxStore {
  // The public parameter name `connectivity` must differ from the
  // private field `_connectivity`, so an initializing formal is impossible.
  OutboxStore(this._backend, {ConnectivityService? connectivity})
      // ignore: prefer_initializing_formals
      : _connectivity = connectivity;

  /// In-memory store (web + tests).
  OutboxStore.memory({ConnectivityService? connectivity})
      : this(InMemoryOutboxBackend(), connectivity: connectivity);

  /// Opens the store for the current platform: Drift on mobile, the
  /// in-memory backend on web.
  static Future<OutboxStore> open({ConnectivityService? connectivity}) async {
    if (kIsWeb) {
      return OutboxStore.memory(connectivity: connectivity);
    }
    return OutboxStore(
      DriftOutboxBackend(AppDatabase()),
      connectivity: connectivity,
    );
  }

  /// Attempts after which automatic sync gives up (entry kept for
  /// manual retry).
  static const int maxAttempts = 5;

  static int _idCounter = 0;

  final OutboxBackend _backend;
  final ConnectivityService? _connectivity;

  /// Online status stream (from [ConnectivityService] when provided,
  /// otherwise always online).
  Stream<bool> get online =>
      _connectivity?.online ?? Stream<bool>.value(true);

  /// Queues a mutation for [tenantId] (the active organization id;
  /// must be non-empty — an unscoped mutation could sync under the
  /// wrong tenant). Returns the entry id. The payload is stored as
  /// JSON; the sender decodes it with [decodePayload].
  Future<String> enqueue({
    required String tenantId,
    required String kind,
    required String orderId,
    required Map<String, dynamic> payload,
  }) async {
    assert(tenantId.isNotEmpty, 'outbox entries must be tenant-scoped');
    final id = '${DateTime.now().microsecondsSinceEpoch}-${_idCounter++}';
    final entry = OutboxEntry(
      id: id,
      tenantId: tenantId,
      kind: kind,
      orderId: orderId,
      payload: jsonEncode(payload),
      createdAt: DateTime.now().millisecondsSinceEpoch,
      attempts: 0,
    );
    await _backend.insertEntry(entry);
    Logger.debug('Outbox', 'enqueued $kind for $orderId ($id)');
    return id;
  }

  /// [tenantId]'s pending entries (retries left), oldest first.
  Future<List<OutboxEntry>> listPending(String tenantId) =>
      _backend.listPending(tenantId);

  /// [tenantId]'s exhausted entries (5 failed attempts) — kept for
  /// manual retry.
  Future<List<OutboxEntry>> listExhausted(String tenantId) =>
      _backend.listExhausted(tenantId);

  Future<void> markDone(String tenantId, String id) =>
      _backend.markDone(tenantId, id);

  /// Records a failed send: attempts + 1, lastError set. Never deletes.
  Future<void> markFailed(String tenantId, String id, String error) =>
      _backend.markFailed(tenantId, id, error);

  /// Parks a terminal-conflict entry (kept, out of auto-replay).
  Future<void> markExhausted(String tenantId, String id, String error) =>
      _backend.markExhausted(tenantId, id, error);

  /// Manual retry: automatic attempts restored, error cleared.
  Future<void> resetAttempts(String tenantId, String id) =>
      _backend.resetAttempts(tenantId, id);

  /// Decodes an entry's stored JSON payload.
  static Map<String, dynamic> decodePayload(OutboxEntry entry) {
    final decoded = jsonDecode(entry.payload);
    if (decoded is Map<String, dynamic>) {
      return decoded;
    }
    return <String, dynamic>{'value': decoded};
  }

  /// Sends [tenantId]'s pending entries in `createdAt` order with
  /// [sender]. Other tenants' entries are never sent by this call.
  ///
  /// * Returns the number of entries confirmed sent.
  /// * When offline (and a [ConnectivityService] was provided) nothing
  ///   is attempted and 0 is returned.
  /// * A retryable failure marks the entry failed and the run continues
  ///   with the next entry; an [OutboxFatalError] marks the entry failed
  ///   and stops the run, so entries after a permanently rejected one
  ///   are not sent out of order.
  Future<int> syncAll(
    String tenantId,
    Future<void> Function(OutboxEntry entry) sender,
  ) async {
    final connectivity = _connectivity;
    if (connectivity != null && !await connectivity.isOnline) {
      Logger.debug('Outbox', 'offline — sync skipped');
      return 0;
    }
    final pending = await listPending(tenantId);
    var synced = 0;
    for (final entry in pending) {
      try {
        await sender(entry);
        await markDone(tenantId, entry.id);
        synced++;
      } on OutboxFatalError catch (e) {
        Logger.error('Outbox', 'fatal send failure for ${entry.id}', e);
        await markFailed(tenantId, entry.id, e.toString());
        break;
      } on Exception catch (e) {
        Logger.error('Outbox', 'send failed for ${entry.id}', e);
        await markFailed(tenantId, entry.id, e.toString());
      }
    }
    Logger.info('Outbox', 'sync finished: $synced/${pending.length} sent');
    return synced;
  }
}
