// Unit tests for the Drift database queue cache (in-memory SQLite).

import 'package:drift/native.dart';
import 'package:ecomate_packing/core/storage/app_database.dart';
import 'package:flutter_test/flutter_test.dart';

const _tenant = 'tenant-1';

void main() {
  group('AppDatabase queue cache', () {
    late AppDatabase db;

    setUp(() {
      db = AppDatabase(NativeDatabase.memory());
    });

    tearDown(() async {
      await db.close();
    });

    test('readCachedPayload returns null when nothing is cached', () async {
      expect(await db.readCachedPayload(_tenant, 'queue'), isNull);
    });

    test('cachePayload round-trips', () async {
      await db.cachePayload(_tenant, 'queue', '{"orders":[]}');
      expect(await db.readCachedPayload(_tenant, 'queue'), '{"orders":[]}');
    });

    test('cachePayload replaces the previous entry', () async {
      await db.cachePayload(_tenant, 'queue', '{"orders":[]}');
      await db.cachePayload(_tenant, 'queue', '{"orders":[1]}');
      expect(await db.readCachedPayload(_tenant, 'queue'), '{"orders":[1]}');
    });

    test('clearCache drops all cached payloads', () async {
      await db.cachePayload(_tenant, 'queue', '{"orders":[]}');
      await db.cachePayload(_tenant, 'stats', '{"packed":1}');
      await db.clearCache();
      expect(await db.readCachedPayload(_tenant, 'queue'), isNull);
      expect(await db.readCachedPayload(_tenant, 'stats'), isNull);
    });
  });
}
