/// Online-first offline wiring: enqueue only on network failure,
/// ordered tenant-isolated replay, 409 terminal, 401 pause, stale
/// cache only on connectivity failure.
library;

import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/core/storage/outbox_store.dart';
import 'package:ecomate_packing/core/storage/queue_cache.dart';
import 'package:ecomate_packing/features/packing/data/packing_repository.dart';
import 'package:ecomate_packing/features/packing/data/packing_sync.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeApi implements PackingApi {
  ApiException? error;
  final List<String> calls = [];

  Future<Map<String, dynamic>> _run(String name) async {
    calls.add(name);
    final e = error;
    if (e != null) throw e;
    return {'success': true};
  }

  @override
  Future<Map<String, dynamic>> getQueue({String? search}) async {
    calls.add('getQueue');
    final e = error;
    if (e != null) throw e;
    return {
      'orders': [
        {
          'id': 'order-1',
          'displayId': 'ORD-261129-0001',
          'customer': {'name': 'Ayesha'},
          'items': <Object?>[],
          'totalItems': 0,
          'statusName': 'Confirmed',
          'statusColor': '#3B82F6',
          'createdAt': '2026-11-29T09:00:00.000Z',
        },
      ],
      'total': 1,
    };
  }

  @override
  Future<Map<String, dynamic>> openOrder(String id) => _run('open:$id');
  @override
  Future<Map<String, dynamic>> getOrderDetail(String id) =>
      _run('detail:$id');
  @override
  Future<Map<String, dynamic>> checkOrder(String code) =>
      _run('check:$code');
  @override
  Future<Map<String, dynamic>> scanOrder(String id, String code) async {
    calls.add('scan:$id:$code');
    final e = error;
    if (e != null) throw e;
    return {'matched': true};
  }

  @override
  Future<Map<String, dynamic>> markDone(String id, String mode) =>
      _run('done:$id:$mode');
  @override
  Future<Map<String, dynamic>> markHold(String id, String r, String? n) =>
      _run('hold:$id:$r');
  @override
  Future<Map<String, dynamic>> releaseLock(String id) =>
      _run('release:$id');
  @override
  Future<Map<String, dynamic>> getStats() async {
    calls.add('getStats');
    final e = error;
    if (e != null) throw e;
    return {'packed': 1, 'held': 2, 'pending': 3};
  }

  @override
  Future<Map<String, dynamic>> getHistory() async {
    calls.add('getHistory');
    final e = error;
    if (e != null) throw e;
    return {'history': <Object?>[]};
  }

  @override
  Future<Map<String, dynamic>> getLoginMethods() => _run('loginMethods');
}

void main() {
  late _FakeApi api;
  late OutboxStore outbox;
  late PackingSyncService sync;
  late PackingRepository repository;
  String? tenant = 'tenant-a';

  setUp(() {
    tenant = 'tenant-a';
    api = _FakeApi();
    outbox = OutboxStore.memory();
    sync = PackingSyncService(
      outbox: outbox,
      api: api,
      tenantIdProvider: () async => tenant,
    );
    repository = PackingRepository(
      api,
      syncService: sync,
      cache: InMemoryQueueCache(),
    );
  });

  tearDown(() => sync.dispose());

  test('online mutation syncs directly, nothing queued', () async {
    final outcome = await repository.markDone('order-1', 'strict_scan');
    expect(outcome, MutationOutcome.synced);
    expect(api.calls, ['done:order-1:strict_scan']);
    expect(await outbox.listPending('tenant-a'), isEmpty);
  });

  test('network failure enqueues, outcome queued', () async {
    api.error = const OfflineException();
    final outcome = await repository.markHold('order-1', 'Other', 'note');
    expect(outcome, MutationOutcome.queued);
    final pending = await outbox.listPending('tenant-a');
    expect(pending.length, 1);
    expect(pending.single.kind, PackingMutationKind.hold);
    expect(OutboxStore.decodePayload(pending.single)['notes'], 'note');
  });

  test('business errors never enqueue', () async {
    for (final error in const [
      ConflictException('locked'),
      ValidationException('bad'),
      ForbiddenException(),
      NotFoundException(),
      UnauthorizedException(),
      ServerException('boom'),
    ]) {
      api.error = error;
      await expectLater(
        repository.markDone('order-1', 'strict_scan'),
        throwsA(isA<ApiException>()),
      );
    }
    expect(await outbox.listPending('tenant-a'), isEmpty);
  });

  test('replay is ordered and tenant-isolated', () async {
    await sync.enqueue(
      kind: PackingMutationKind.scan,
      orderId: 'order-1',
      payload: {'code': 'SKU-A'},
    );
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-1',
      payload: {'verificationMode': 'strict_scan'},
    );
    // Another tenant's row must never sync under tenant-a.
    await outbox.enqueue(
      tenantId: 'tenant-b',
      kind: PackingMutationKind.pack,
      orderId: 'order-9',
      payload: {'verificationMode': 'strict_scan'},
    );
    await sync.syncNow();
    expect(api.calls, ['scan:order-1:SKU-A', 'done:order-1:strict_scan']);
    expect(await outbox.listPending('tenant-a'), isEmpty);
    expect((await outbox.listPending('tenant-b')).length, 1);
  });

  test('409 replay parks a conflict, no infinite retry', () async {
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-1',
      payload: {'verificationMode': 'strict_scan'},
    );
    api.error = const ConflictException('already packed');
    await sync.syncNow();
    expect(await outbox.listPending('tenant-a'), isEmpty);
    expect(sync.status.conflicts.length, 1);
    expect(sync.status.conflicts.single.lastError, contains('already packed'));
    // Second run sends nothing (parked), discard clears it.
    api.calls.clear();
    await sync.syncNow();
    expect(api.calls, isEmpty);
    await sync.discardConflict(sync.status.conflicts.single);
    expect(sync.status.conflicts, isEmpty);
  });

  test('401 pauses sync and keeps rows untouched', () async {
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-1',
      payload: {'verificationMode': 'strict_scan'},
    );
    api.error = const UnauthorizedException();
    await sync.syncNow();
    expect(sync.status.authPaused, isTrue);
    final pending = await outbox.listPending('tenant-a');
    expect(pending.length, 1);
    expect(pending.single.attempts, 0);
  });

  test('retryable failure increments attempts, same order blocked',
      () async {
    await sync.enqueue(
      kind: PackingMutationKind.scan,
      orderId: 'order-1',
      payload: {'code': 'SKU-A'},
    );
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-1',
      payload: {'verificationMode': 'strict_scan'},
    );
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-2',
      payload: {'verificationMode': 'strict_scan'},
    );
    api.error = const OfflineException();
    await sync.syncNow();
    // order-1 scan attempted, its pack skipped (sequence), order-2 tried.
    expect(api.calls, ['scan:order-1:SKU-A', 'done:order-2:strict_scan']);
    final pending = await outbox.listPending('tenant-a');
    expect(pending.length, 3);
  });

  test('queue: online first, stale cache only on network failure',
      () async {
    final live = await repository.getQueue();
    expect(live.isStale, isFalse);
    expect(live.orders.length, 1);

    api.error = const OfflineException();
    final cached = await repository.getQueue();
    expect(cached.isStale, isTrue);
    expect(cached.cachedAt, isNotNull);
    expect(cached.orders.single.id, 'order-1');

    // Business error never falls back to cache.
    api.error = const ForbiddenException();
    await expectLater(repository.getQueue(), throwsA(isA<ApiException>()));
  });

  test('queue cache is tenant-isolated', () async {
    await repository.getQueue();
    tenant = 'tenant-b';
    api.error = const OfflineException();
    await expectLater(
      repository.getQueue(),
      throwsA(isA<OfflineException>()),
    );
  });

  test('open order offline fails honestly, never from cache', () async {
    await repository.getQueue(); // populate cache
    api.error = const OfflineException();
    await expectLater(
      repository.openOrder('order-1'),
      throwsA(
        isA<OfflineException>().having(
          (e) => e.message,
          'message',
          contains('cannot be locked'),
        ),
      ),
    );
  });

  test('new mutation queues behind pending same-order work', () async {
    api.error = const OfflineException();
    await repository.markHold('order-1', 'Other', null);
    api.calls.clear();
    // Still offline: sync attempt first, then queue behind.
    final outcome = await repository.markDone('order-1', 'manual_allowed');
    expect(outcome, MutationOutcome.queued);
    final pending = await outbox.listPending('tenant-a');
    expect(pending.map((e) => e.kind), [
      PackingMutationKind.hold,
      PackingMutationKind.pack,
    ]);
    // Back online: replay preserves order.
    api.error = null;
    api.calls.clear();
    await sync.syncNow();
    expect(api.calls, ['hold:order-1:Other', 'done:order-1:manual_allowed']);
  });
}
