// Drift database: the offline outbox + the cached-queue store.
//
// Tables:
// * [OutboxEntries] — pending mutations (pack / hold / scan) waiting to
//   sync. Never silently dropped: entries stay until the server confirms
//   them, and entries that exhausted their retries stay for manual retry.
// * [CachedQueues] — the last fetched packing queue, shown when offline
//   with an "offline — showing cached" state.
//
// The database file lives in the app documents directory
// (`ecomate_packing.db`, see `database_connection.dart`). On web the
// executor is unavailable (Drift on web needs a WASM setup with a
// bundled sqlite3.wasm asset — out of scope for this mobile-first v1);
// the app therefore never constructs [AppDatabase] on web and instead
// uses the in-memory outbox backend (see `OutboxStore.open`). Web is
// compile-proof only.

import 'package:drift/drift.dart';

import 'database_connection.dart';

part 'app_database.g.dart';

/// Pending mutation waiting to sync. `payload` is the JSON-encoded
/// request body; `kind` is the mutation kind (`pack`, `hold`, `scan`, …).
class OutboxEntries extends Table {
  TextColumn get id => text()();

  TextColumn get kind => text()();

  TextColumn get orderId => text()();

  TextColumn get payload => text()();

  /// Epoch milliseconds, UTC. Sync order is `createdAt` ascending.
  IntColumn get createdAt => integer()();

  /// Failed send attempts. At 5 the entry is exhausted: it is kept for
  /// manual retry, never deleted, and skipped by automatic sync.
  IntColumn get attempts => integer().withDefault(const Constant(0))();

  TextColumn get lastError => text().nullable()();

  @override
  Set<Column> get primaryKey => {id};
}

/// One cached payload per key (e.g. key `queue` → the queue JSON).
class CachedQueues extends Table {
  TextColumn get id => text()();

  TextColumn get payload => text()();

  /// Epoch milliseconds, UTC.
  IntColumn get cachedAt => integer()();

  @override
  Set<Column> get primaryKey => {id};
}

@DriftDatabase(tables: [OutboxEntries, CachedQueues])
class AppDatabase extends _$AppDatabase {
  /// Opens the database. Pass an explicit [executor] in tests
  /// (`NativeDatabase.memory()`); otherwise the platform file database
  /// from `database_connection.dart` is used.
  AppDatabase([QueryExecutor? executor])
      : super(executor ?? createDatabaseExecutor());

  @override
  int get schemaVersion => 1;

  // --- Queue cache -------------------------------------------------------

  /// Stores [payload] (already JSON-encoded) under [id], replacing any
  /// previous entry.
  Future<void> cachePayload(String id, String payload) async {
    await into(cachedQueues).insertOnConflictUpdate(
      CachedQueuesCompanion.insert(
        id: id,
        payload: payload,
        cachedAt: DateTime.now().millisecondsSinceEpoch,
      ),
    );
  }

  /// Returns the cached payload for [id], or null when nothing is cached.
  Future<String?> readCachedPayload(String id) async {
    final row = await (select(cachedQueues)
          ..where((t) => t.id.equals(id)))
        .getSingleOrNull();
    return row?.payload;
  }

  /// Drops all cached payloads (e.g. on sign-out).
  Future<void> clearCache() => delete(cachedQueues).go();
}
