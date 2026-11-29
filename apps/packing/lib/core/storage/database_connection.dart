// Platform-selected database executor for [AppDatabase].
//
// The io implementation opens the file database; the web stub throws
// (web is compile-proof only — see `app_database.dart`). Both files
// export the same `createDatabaseExecutor` function.

export 'database_connection_stub.dart'
    if (dart.library.io) 'database_connection_io.dart';
