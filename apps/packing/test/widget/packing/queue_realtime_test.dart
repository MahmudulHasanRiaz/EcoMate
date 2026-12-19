import 'dart:async';

import 'package:ecomate_packing/core/realtime/tenant_realtime_client.dart';
import 'package:ecomate_packing/features/packing/presentation/queue_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

class _FakeRealtime implements TenantRealtimeSource {
  final StreamController<void> controller =
      StreamController<void>.broadcast();
  int acquires = 0;
  int releases = 0;

  @override
  Stream<void> get packingInvalidations => controller.stream;

  @override
  void acquire() => acquires++;

  @override
  void release() => releases++;
}

/// WS-first: the queue refreshes on `tenant.invalidate` pushes (and
/// the reconnect heal, which arrives on the same stream), not on the
/// old 15 s poll.
void main() {
  testWidgets('invalidation burst coalesces into one refetch; no 15 s poll',
      (tester) async {
    final repository = FakePackingRepository();
    final realtime = _FakeRealtime();
    await tester.pumpWidget(
      MaterialApp(
        home: QueuePage(
          repository: repository,
          enableCamera: false,
          realtime: realtime,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(repository.getQueueCalls, 1);
    expect(realtime.acquires, 1);

    // 16 s pass: the old 15 s poll would have refetched by now.
    await tester.pump(const Duration(seconds: 16));
    await tester.pumpAndSettle();
    expect(repository.getQueueCalls, 1);

    // Burst of invalidations (bulk change / reconnect heal) -> one
    // debounced refetch.
    realtime.controller.add(null);
    realtime.controller.add(null);
    realtime.controller.add(null);
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(repository.getQueueCalls, 2);

    // Unmount releases the shared socket.
    await tester.pumpWidget(const MaterialApp(home: SizedBox()));
    expect(realtime.releases, 1);
    await realtime.controller.close();
  });
}
