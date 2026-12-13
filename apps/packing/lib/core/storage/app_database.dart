// Drift database: the offline outbox + the cached-queue store.
//
// Tables:
// * [OutboxEntries] — pending mutations (pack / hold / scan) waiting to
//   sync. Never silently dropped: entries stay until the server confirms
//   them, and entries that exhausted their retries stay for manual retry.
// * [CachedQueues] — the last fetched packing payloads. Online-first:
//   served ONLY when the online fetch fails on connectivity, always
//   labelled stale with the cached-at time; a successful fetch
//   overwrites them.
//
// Tenant scoping (schema v2): every row carries `tenantId` (the Better
// Auth organization id, identical to the tenant UUID). Reads, writes
// and sync are always scoped to the active tenant, so one tenant's
// pending mutations or cached queue can never surface or sync under
// another tenant after an org switch. Rows are partitioned, never
// cleared on switch/sign-out: pending mutations must not be dropped,
// and they sync when the user returns to that tenant. Pre-v2 outbox
// rows migrate with tenantId '' (unknown tenant) and are therefore
// never listed or synced under a real tenant — retained, fail-closed.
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

  /// Owning tenant (organization id). '' only for pre-v2 migrated rows
  /// whose tenant is unknown; such rows never sync (fail-closed).
  TextColumn get tenantId => text().withDefault(const Constant(''))();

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

/// One cached payload per (tenant, key) (e.g. key `queue` → queue JSON).
class CachedQueues extends Table {
  /// Owning tenant (organization id).
  TextColumn get tenantId => text().withDefault(const Constant(''))();

  TextColumn get id => text()();

  TextColumn get payload => text()();

  /// Epoch milliseconds, UTC.
  IntColumn get cachedAt => integer()();

  @override
  Set<Column> get primaryKey => {tenantId, id};
}

@DriftDatabase(tables: [OutboxEntries, CachedQueues])
class AppDatabase extends _$AppDatabase {
  /// Opens the database. Pass an explicit [executor] in tests
  /// (`NativeDatabase.memory()`); otherwise the platform file database
  /// from `database_connection.dart` is used.
  AppDatabase([QueryExecutor? executor])
      : super(executor ?? createDatabaseExecutor());

  @override
  int get schemaVersion => 2;

  @override
  MigrationStrategy get migration => MigrationStrategy(
        onUpgrade: (migrator, from, to) async {
          if (from < 2) {
            // Outbox: add tenantId (existing rows get '' = unknown
            // tenant, retained but never synced under a real tenant).
            await migrator.addColumn(outboxEntries, outboxEntries.tenantId);
            // Cached queues are disposable and their primary key gains
            // tenantId, which SQLite cannot alter in place — recreate.
            await customStatement('DROP TABLE IF EXISTS cached_queues');
            await migrator.createTable(cachedQueues);
          }
        },
      );

  // --- Queue cache -------------------------------------------------------

  /// Stores [payload] (already JSON-encoded) under ([tenantId], [id]),
  /// replacing any previous entry for that tenant and key.
  Future<void> cachePayload(String tenantId, String id, String payload) async {
    await into(cachedQueues).insertOnConflictUpdate(
      CachedQueuesCompanion.insert(
        tenantId: Value(tenantId),
        id: id,
        payload: payload,
        cachedAt: DateTime.now().millisecondsSinceEpoch,
      ),
    );
  }

  /// Returns [tenantId]'s cached payload for [id], or null. Another
  /// tenant's payload under the same key is never returned.
  Future<String?> readCachedPayload(String tenantId, String id) async {
    final row = await readCachedEntry(tenantId, id);
    return row?.payload;
  }

  /// Full cached row (payload + cachedAt) for stale labelling.
  Future<CachedQueue?> readCachedEntry(String tenantId, String id) =>
      (select(cachedQueues)
            ..where((t) => t.tenantId.equals(tenantId) & t.id.equals(id)))
          .getSingleOrNull();

  /// Drops one tenant's cached payloads. The cache is disposable; the
  /// outbox is never cleared this way (pending mutations are kept).
  Future<void> clearCacheForTenant(String tenantId) =>
      (delete(cachedQueues)..where((t) => t.tenantId.equals(tenantId))).go();

  /// Drops all cached payloads (e.g. on sign-out).
  Future<void> clearCache() => delete(cachedQueues).go();
}
