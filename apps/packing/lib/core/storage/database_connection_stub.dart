// Web stub for the database executor.
//
// Drift on web needs a WASM setup with a bundled sqlite3.wasm asset,
// which this mobile-first v1 does not ship. The app never constructs
// [AppDatabase] on web — `OutboxStore.open` picks the in-memory outbox
// backend instead — so this executor is never invoked; it only has to
// compile so `flutter build web` stays a valid compile proof.

import 'package:drift/drift.dart';

QueryExecutor createDatabaseExecutor() {
  throw UnsupportedError(
    'The file database is not available on web. '
    'Use the Android or iOS app for offline packing.',
  );
}
