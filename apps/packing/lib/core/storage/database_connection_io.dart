// File database executor (io platforms: Android, iOS, macOS, Windows,
// Linux). The database file is `ecomate_packing.db` in the app
// documents directory; `NativeDatabase.createInBackground` opens it off
// the UI thread.

import 'dart:io';

import 'package:drift/drift.dart';
import 'package:drift/native.dart';
import 'package:path_provider/path_provider.dart';

QueryExecutor createDatabaseExecutor() {
  return LazyDatabase(() async {
    final dir = await getApplicationDocumentsDirectory();
    final file = File('${dir.path}/ecomate_packing.db');
    return NativeDatabase.createInBackground(file);
  });
}
