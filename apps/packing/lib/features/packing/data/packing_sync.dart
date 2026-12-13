/// Online-first sync engine for packing mutations (Boss, 2026-12-13).
///
/// The app is ONLINE-FIRST, not offline-first: every mutation is
/// attempted against the server first (see [PackingRepository]); only
/// a network failure enqueues it here. This service replays the
/// tenant-scoped outbox in `createdAt` order — per-order sequence is
/// preserved (a failed entry blocks later entries for the SAME order
/// in that run, never other orders).
///
/// Failure policy, never silent:
/// * network / 5xx — retryable; attempts + 1, exponential-ish backoff
///   timer, existing 5-attempt cap, then manual retry.
/// * 401 — sync pauses, rows are kept, UI prompts re-login. Attempts
///   are NOT incremented (the mutation was never judged).
/// * 409 / 400 / 422 / 403 / 404 — terminal conflict: the entry is
///   parked (attempts = cap, `Conflict:`-prefixed error), removed
///   from auto-replay, and surfaced in the UI for retry/discard.
///   Never silently dropped, never retried forever.
///
/// Triggers: connectivity regain, app resume + shell mount (login /
/// org select) via [PackingSyncService.syncNow] calls from the shell,
/// and manual retry from the sync banner / More page. After every
/// completed run [syncCompleted] fires so screens revalidate online.
library;

import 'dart:async';

import '../../../core/api/api_exceptions.dart';
import '../../../core/l10n/locale_controller.dart';
import '../../../core/api/packing_api.dart';
import '../../../core/storage/app_database.dart' show OutboxEntry;
import '../../../core/storage/outbox_store.dart';
import '../../../core/utils/connectivity.dart';
import '../../../core/utils/logger.dart';

/// Outcome of one mutation attempt.
enum MutationOutcome {
  /// Server confirmed it.
  synced,

  /// Network failed; stored in the outbox for replay. The UI must say
  /// "pending sync" — never present this as server-confirmed.
  queued,
}

/// Snapshot the sync banner / More page render.
class PackingSyncStatus {
  const PackingSyncStatus({
    this.pendingCount = 0,
    this.conflicts = const [],
    this.exhaustedCount = 0,
    this.isSyncing = false,
    this.authPaused = false,
  });

  /// Entries still auto-replayable (retries left).
  final int pendingCount;

  /// Terminal-conflict entries awaiting a human decision.
  final List<OutboxEntry> conflicts;

  /// Non-conflict entries that used up automatic retries.
  final int exhaustedCount;
  final bool isSyncing;

  /// Last run hit 401: paused until the user signs in again.
  final bool authPaused;

  bool get needsAttention =>
      pendingCount > 0 || conflicts.isNotEmpty || exhaustedCount > 0;

  PackingSyncStatus copyWith({
    int? pendingCount,
    List<OutboxEntry>? conflicts,
    int? exhaustedCount,
    bool? isSyncing,
    bool? authPaused,
  }) {
    return PackingSyncStatus(
      pendingCount: pendingCount ?? this.pendingCount,
      conflicts: conflicts ?? this.conflicts,
      exhaustedCount: exhaustedCount ?? this.exhaustedCount,
      isSyncing: isSyncing ?? this.isSyncing,
      authPaused: authPaused ?? this.authPaused,
    );
  }
}

/// Outbox `kind` values for packing mutations.
abstract final class PackingMutationKind {
  static const String pack = 'pack';
  static const String hold = 'hold';
  static const String scan = 'scan';
}

class PackingSyncService {
  PackingSyncService({
    required this.outbox,
    required this.api,
    required this.tenantIdProvider,
    ConnectivityService? connectivity,
  }) {
    if (connectivity != null) {
      _connectivitySub = connectivity.online.listen((online) {
        if (online) {
          Logger.debug('PackingSync', 'connectivity regained — syncing');
          unawaited(syncNow());
        }
      });
    }
  }

  final OutboxStore outbox;
  final PackingApi api;

  /// Active tenant (organization id), or null when signed out / no org.
  final Future<String?> Function() tenantIdProvider;

  StreamSubscription<bool>? _connectivitySub;
  Timer? _backoffTimer;
  bool _running = false;
  int _consecutiveFailedRuns = 0;

  PackingSyncStatus _status = const PackingSyncStatus();
  final StreamController<PackingSyncStatus> _statusController =
      StreamController<PackingSyncStatus>.broadcast();
  final StreamController<void> _completedController =
      StreamController<void>.broadcast();

  PackingSyncStatus get status => _status;

  /// Emits the current status immediately, then every change.
  Stream<PackingSyncStatus> get statusStream async* {
    yield _status;
    yield* _statusController.stream;
  }

  /// Fires after each completed sync run (even an empty one) so
  /// screens revalidate their data online — resume / reconnect /
  /// post-sync freshness without polling harder.
  Stream<void> get syncCompleted => _completedController.stream;

  Future<void> dispose() async {
    _backoffTimer?.cancel();
    await _connectivitySub?.cancel();
    await _statusController.close();
    await _completedController.close();
  }

  void _emit(PackingSyncStatus next) {
    _status = next;
    if (!_statusController.isClosed) _statusController.add(next);
  }

  /// Reloads counts for the active tenant (no sending).
  Future<void> refreshStatus() async {
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) {
      _emit(const PackingSyncStatus());
      return;
    }
    final pending = await outbox.listPending(tenantId);
    final exhausted = await outbox.listExhausted(tenantId);
    final conflicts = exhausted.where(_isConflict).toList();
    _emit(
      _status.copyWith(
        pendingCount: pending.length,
        conflicts: conflicts,
        exhaustedCount: exhausted.length - conflicts.length,
      ),
    );
  }

  static bool _isConflict(OutboxEntry entry) =>
      (entry.lastError ?? '').startsWith('Conflict:');

  /// Queues a mutation for the active tenant. Returns false when
  /// there is no active tenant (caller must surface the original
  /// error instead of pretending the work is saved).
  Future<bool> enqueue({
    required String kind,
    required String orderId,
    required Map<String, dynamic> payload,
  }) async {
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) return false;
    await outbox.enqueue(
      tenantId: tenantId,
      kind: kind,
      orderId: orderId,
      payload: payload,
    );
    await refreshStatus();
    return true;
  }

  /// Pending (auto-replayable) entries for one order, oldest first.
  Future<List<OutboxEntry>> pendingForOrder(String orderId) async {
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) return const [];
    final pending = await outbox.listPending(tenantId);
    return pending.where((e) => e.orderId == orderId).toList();
  }

  /// Manual retry: exhausted non-conflict entries get their attempts
  /// back, then a normal run. Conflicts stay parked until the user
  /// retries/discards them individually.
  Future<void> retryExhausted() async {
    final tenantId = await tenantIdProvider();
    if (tenantId != null && tenantId.isNotEmpty) {
      for (final entry in await outbox.listExhausted(tenantId)) {
        if (!_isConflict(entry)) {
          await outbox.resetAttempts(tenantId, entry.id);
        }
      }
    }
    await syncNow(manual: true);
  }

  /// User decision on a conflicted entry: try it again.
  Future<void> retryConflict(OutboxEntry entry) async {
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) return;
    await outbox.resetAttempts(tenantId, entry.id);
    await syncNow(manual: true);
  }

  /// User decision on a conflicted entry: discard it. Explicit human
  /// action only — the engine itself never drops an entry.
  Future<void> discardConflict(OutboxEntry entry) async {
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) return;
    await outbox.markDone(tenantId, entry.id);
    await refreshStatus();
  }

  /// One replay run for the active tenant. Other tenants' rows are
  /// never touched. Safe to call often: concurrent calls collapse.
  Future<void> syncNow({bool manual = false}) async {
    if (manual) _consecutiveFailedRuns = 0;
    if (_running) return;
    final tenantId = await tenantIdProvider();
    if (tenantId == null || tenantId.isEmpty) {
      await refreshStatus();
      return;
    }
    _running = true;
    _backoffTimer?.cancel();
    _emit(_status.copyWith(isSyncing: true));
    var sent = 0;
    var retryableFailure = false;
    try {
      final pending = await outbox.listPending(tenantId);
      final blockedOrders = <String>{};
      for (final entry in pending) {
        // Preserve per-order sequence: an earlier failure/conflict
        // for this order parks its later entries for this run.
        if (blockedOrders.contains(entry.orderId)) continue;
        try {
          await _send(entry);
          await outbox.markDone(tenantId, entry.id);
          sent++;
        } on UnauthorizedException {
          // Session dead: pause everything, keep rows untouched.
          _emit(_status.copyWith(authPaused: true));
          Logger.error('PackingSync', '401 — sync paused, re-login needed');
          break;
        } on ConflictException catch (e) {
          await _parkConflict(tenantId, entry, e);
          blockedOrders.add(entry.orderId);
        } on ValidationException catch (e) {
          await _parkConflict(tenantId, entry, e);
          blockedOrders.add(entry.orderId);
        } on ForbiddenException catch (e) {
          await _parkConflict(tenantId, entry, e);
          blockedOrders.add(entry.orderId);
        } on NotFoundException catch (e) {
          await _parkConflict(tenantId, entry, e);
          blockedOrders.add(entry.orderId);
        } on ApiException catch (e) {
          // Offline / 5xx / timeout: retryable.
          retryableFailure = true;
          await outbox.markFailed(tenantId, entry.id, e.message);
          blockedOrders.add(entry.orderId);
        } catch (e) {
          retryableFailure = true;
          await outbox.markFailed(tenantId, entry.id, e.toString());
          blockedOrders.add(entry.orderId);
        }
      }
      if (sent > 0) {
        _emit(_status.copyWith(authPaused: false));
      }
    } finally {
      _running = false;
      _emit(_status.copyWith(isSyncing: false));
      await refreshStatus();
      if (!_completedController.isClosed) _completedController.add(null);
    }
    Logger.info('PackingSync', 'run finished: $sent sent');
    if (retryableFailure && !_status.authPaused) {
      _scheduleBackoff();
    } else {
      _consecutiveFailedRuns = 0;
    }
  }

  Future<void> _parkConflict(
    String tenantId,
    OutboxEntry entry,
    ApiException error,
  ) async {
    Logger.error(
      'PackingSync',
      'terminal conflict ${entry.kind} ${entry.orderId}: ${error.message}',
    );
    await outbox.markExhausted(
      tenantId,
      entry.id,
      'Conflict: ${error.localizedMessage}',
    );
  }

  /// Exponential-ish backoff between automatic runs: 15s, 30s, 60s,
  /// 2m, capped at 5m. Connectivity regain / resume / manual retry
  /// always run immediately regardless of the timer.
  void _scheduleBackoff() {
    _consecutiveFailedRuns++;
    final seconds = 15 << (_consecutiveFailedRuns - 1).clamp(0, 4);
    final delay = Duration(seconds: seconds > 300 ? 300 : seconds);
    _backoffTimer?.cancel();
    _backoffTimer = Timer(delay, () => unawaited(syncNow()));
    Logger.debug('PackingSync', 'backoff retry in ${delay.inSeconds}s');
  }

  /// Replays one entry against the existing packing endpoints. No new
  /// backend contract: same calls the online path makes.
  Future<void> _send(OutboxEntry entry) async {
    final payload = OutboxStore.decodePayload(entry);
    switch (entry.kind) {
      case PackingMutationKind.pack:
        await api.markDone(
          entry.orderId,
          payload['verificationMode'] as String? ?? 'strict_scan',
        );
      case PackingMutationKind.hold:
        await api.markHold(
          entry.orderId,
          payload['reason'] as String? ?? 'Other',
          payload['notes'] as String?,
        );
      case PackingMutationKind.scan:
        final result = await api.scanOrder(
          entry.orderId,
          payload['code'] as String? ?? '',
        );
        if (result['matched'] != true) {
          // Server judged the queued scan a no-match: terminal, the
          // packer must see it (their local verify was wrong).
          throw ConflictException(
            LocaleController.instance.strings.queuedScanMismatch,
          );
        }
      default:
        throw ConflictException(
          LocaleController.instance.strings.unknownQueuedAction(entry.kind),
        );
    }
  }
}
