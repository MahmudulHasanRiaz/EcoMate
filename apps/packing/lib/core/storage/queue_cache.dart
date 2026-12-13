// Tenant-scoped payload cache for online-first reads.
//
// Online-first rule (Boss, 2026-12-13): every read tries the network
// first; the cache is served ONLY when the network attempt fails with
// a connectivity error, and then always labelled stale with its
// cached-at time. A successful fetch overwrites the cache. The cache
// is never served while online works.
//
// Rows are partitioned by tenantId (organization id) exactly like the
// outbox, so one tenant's cached queue can never surface under another
// tenant after an org switch.

import 'app_database.dart';

/// One cached payload plus when it was stored (epoch milliseconds).
class CachedPayload {
  const CachedPayload({required this.payload, required this.cachedAt});

  final String payload;
  final int cachedAt;

  DateTime get cachedAtTime =>
      DateTime.fromMillisecondsSinceEpoch(cachedAt, isUtc: true).toLocal();
}

abstract class QueueCache {
  Future<void> write(String tenantId, String key, String payload);

  Future<CachedPayload?> read(String tenantId, String key);
}

/// Drift (SQLite) cache — shares the [AppDatabase] with the outbox.
class DriftQueueCache implements QueueCache {
  DriftQueueCache(this._db);

  final AppDatabase _db;

  @override
  Future<void> write(String tenantId, String key, String payload) =>
      _db.cachePayload(tenantId, key, payload);

  @override
  Future<CachedPayload?> read(String tenantId, String key) async {
    final row = await _db.readCachedEntry(tenantId, key);
    if (row == null) return null;
    return CachedPayload(payload: row.payload, cachedAt: row.cachedAt);
  }
}

/// In-memory cache: web fallback (no SQLite file on web — cached data
/// does not survive a page reload; stated honestly in the UI/docs)
/// and tests.
class InMemoryQueueCache implements QueueCache {
  final Map<String, CachedPayload> _entries = {};

  @override
  Future<void> write(String tenantId, String key, String payload) async {
    _entries['$tenantId/$key'] = CachedPayload(
      payload: payload,
      cachedAt: DateTime.now().millisecondsSinceEpoch,
    );
  }

  @override
  Future<CachedPayload?> read(String tenantId, String key) async =>
      _entries['$tenantId/$key'];
}
