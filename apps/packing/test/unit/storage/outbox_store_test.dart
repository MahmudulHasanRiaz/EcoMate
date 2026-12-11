// Unit tests for OutboxStore against the real Drift database
// (in-memory SQLite) and against the in-memory backend (web fallback).
// No network, no platform channels.

import 'package:drift/native.dart';
import 'package:ecomate_packing/core/storage/app_database.dart';
import 'package:ecomate_packing/core/storage/outbox_store.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> _tick() => Future<void>.delayed(const Duration(milliseconds: 2));

OutboxStore driftStore(AppDatabase db) =>
    OutboxStore(DriftOutboxBackend(db));

void runStoreTests(String label, OutboxStore Function() create) {
  group(label, () {
    late OutboxStore store;

    setUp(() {
      store = create();
    });

    test('enqueue + listPending round-trips kind, order and payload', () async {
      final id = await store.enqueue(
        kind: 'pack',
        orderId: 'order-1',
        payload: <String, dynamic>{'verificationMode': 'strict_scan'},
      );
      final pending = await store.listPending();
      expect(pending, hasLength(1));
      expect(pending.first.id, id);
      expect(pending.first.kind, 'pack');
      expect(pending.first.orderId, 'order-1');
      expect(pending.first.attempts, 0);
      expect(pending.first.lastError, isNull);
      expect(
        OutboxStore.decodePayload(pending.first),
        <String, dynamic>{'verificationMode': 'strict_scan'},
      );
    });

    test('pending entries come back oldest first', () async {
      await store.enqueue(kind: 'pack', orderId: 'a', payload: const {});
      await _tick();
      await store.enqueue(kind: 'hold', orderId: 'b', payload: const {});
      await _tick();
      await store.enqueue(kind: 'scan', orderId: 'c', payload: const {});
      final pending = await store.listPending();
      expect(
        pending.map((e) => e.orderId).toList(),
        <String>['a', 'b', 'c'],
      );
    });

    test('markDone removes the entry', () async {
      final id = await store.enqueue(
        kind: 'pack',
        orderId: 'order-1',
        payload: const {},
      );
      await store.markDone(id);
      expect(await store.listPending(), isEmpty);
    });

    test('markFailed increments attempts and records the error', () async {
      final id = await store.enqueue(
        kind: 'pack',
        orderId: 'order-1',
        payload: const {},
      );
      await store.markFailed(id, 'HTTP 500');
      final pending = await store.listPending();
      expect(pending.first.attempts, 1);
      expect(pending.first.lastError, 'HTTP 500');
    });

    test('after 5 failures the entry is exhausted but never dropped', () async {
      final id = await store.enqueue(
        kind: 'pack',
        orderId: 'order-1',
        payload: const {},
      );
      for (var i = 0; i < OutboxStore.maxAttempts; i++) {
        await store.markFailed(id, 'HTTP 500');
      }
      expect(await store.listPending(), isEmpty);
      final exhausted = await store.listExhausted();
      expect(exhausted, hasLength(1));
      expect(exhausted.first.id, id);
      expect(exhausted.first.attempts, OutboxStore.maxAttempts);
      // A 6th failure still keeps it — nothing is silently dropped.
      await store.markFailed(id, 'HTTP 500');
      expect(await store.listExhausted(), hasLength(1));
    });

    test('syncAll sends in order and deletes confirmed entries', () async {
      await store.enqueue(kind: 'pack', orderId: 'a', payload: const {});
      await _tick();
      await store.enqueue(kind: 'pack', orderId: 'b', payload: const {});
      final sent = <String>[];
      final synced = await store.syncAll((entry) async {
        sent.add(entry.orderId);
      });
      expect(synced, 2);
      expect(sent, <String>['a', 'b']);
      expect(await store.listPending(), isEmpty);
    });

    test('syncAll continues past a retryable failure', () async {
      await store.enqueue(kind: 'pack', orderId: 'a', payload: const {});
      await _tick();
      await store.enqueue(kind: 'pack', orderId: 'b', payload: const {});
      final sent = <String>[];
      final synced = await store.syncAll((entry) async {
        if (entry.orderId == 'a') {
          throw Exception('HTTP 500');
        }
        sent.add(entry.orderId);
      });
      expect(synced, 1);
      expect(sent, <String>['b']);
      final pending = await store.listPending();
      expect(pending, hasLength(1));
      expect(pending.first.orderId, 'a');
      expect(pending.first.attempts, 1);
    });

    test('syncAll stops on a fatal (non-retryable) error', () async {
      await store.enqueue(kind: 'pack', orderId: 'a', payload: const {});
      await _tick();
      await store.enqueue(kind: 'pack', orderId: 'b', payload: const {});
      await _tick();
      await store.enqueue(kind: 'pack', orderId: 'c', payload: const {});
      final sent = <String>[];
      final synced = await store.syncAll((entry) async {
        if (entry.orderId == 'b') {
          throw const OutboxFatalError('HTTP 400 validation failed');
        }
        sent.add(entry.orderId);
      });
      expect(synced, 1);
      expect(sent, <String>['a']);
      final pending = await store.listPending();
      expect(
        pending.map((e) => e.orderId).toList(),
        <String>['b', 'c'],
      );
      expect(pending.first.attempts, 1);
      expect(pending.first.lastError, contains('HTTP 400'));
    });
  });
}

void main() {
  group('OutboxStore with Drift (in-memory SQLite)', () {
    late AppDatabase db;

    setUp(() {
      db = AppDatabase(NativeDatabase.memory());
    });

    tearDown(() async {
      await db.close();
    });

    runStoreTests('drift backend', () => driftStore(db));
  });

  group('OutboxStore with in-memory backend (web fallback)', () {
    runStoreTests('memory backend', OutboxStore.memory);
  });
}
