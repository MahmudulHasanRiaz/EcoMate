/// Sync status banner + stale-data banner (online-first honesty).
///
/// Shows only when there is something to say: queued mutations
/// pending sync, terminal conflicts needing a human decision,
/// exhausted retries, a 401-paused sync, or data served from cache.
/// Compact, 4px radius, theme-aware; English only (the packing UI
/// language — never mixed).
library;

import 'package:material_ui/material_ui.dart';

import '../../../core/storage/app_database.dart' show OutboxEntry;
import '../data/packing_sync.dart';
import 'packing_tokens.dart';

/// "Offline — showing cached data from 14:32" strip. Cached data is
/// never presented as live.
class StaleDataBanner extends StatelessWidget {
  const StaleDataBanner({super.key, this.cachedAt});

  final DateTime? cachedAt;

  @override
  Widget build(BuildContext context) {
    final at = cachedAt;
    final time = at == null
        ? ''
        : ' from ${at.hour.toString().padLeft(2, '0')}:'
              '${at.minute.toString().padLeft(2, '0')}';
    return _BannerShell(
      icon: Icons.cloud_off_outlined,
      color: PackingTokens.warning,
      text: 'Offline — showing cached data$time. '
          'It may not be up to date.',
    );
  }
}

/// Pending-sync / conflict strip driven by [PackingSyncService].
class SyncStatusBanner extends StatelessWidget {
  const SyncStatusBanner({super.key, required this.service});

  final PackingSyncService? service;

  @override
  Widget build(BuildContext context) {
    final sync = service;
    if (sync == null) return const SizedBox.shrink();
    return StreamBuilder<PackingSyncStatus>(
      stream: sync.statusStream,
      initialData: sync.status,
      builder: (context, snapshot) {
        final status = snapshot.data ?? sync.status;
        if (!status.needsAttention && !status.authPaused) {
          return const SizedBox.shrink();
        }
        final parts = <String>[
          if (status.authPaused)
            'Session expired — sign in again to sync queued work.',
          if (status.pendingCount > 0)
            '${status.pendingCount} change'
                '${status.pendingCount == 1 ? '' : 's'} pending sync.',
          if (status.exhaustedCount > 0)
            '${status.exhaustedCount} change'
                '${status.exhaustedCount == 1 ? '' : 's'} could not sync.',
          if (status.conflicts.isNotEmpty)
            '${status.conflicts.length} conflict'
                '${status.conflicts.length == 1 ? '' : 's'} need review.',
        ];
        return _BannerShell(
          icon: status.conflicts.isNotEmpty
              ? Icons.error_outline
              : Icons.sync_outlined,
          color: status.conflicts.isNotEmpty
              ? PackingTokens.danger
              : PackingTokens.warning,
          text: parts.join(' '),
          actions: [
            if (status.conflicts.isNotEmpty)
              TextButton(
                onPressed: () => showSyncConflicts(context, sync),
                child: const Text('Review'),
              ),
            TextButton(
              onPressed: status.isSyncing
                  ? null
                  : () => sync.retryExhausted(),
              child: Text(status.isSyncing ? 'Syncing…' : 'Sync now'),
            ),
          ],
        );
      },
    );
  }
}

class _BannerShell extends StatelessWidget {
  const _BannerShell({
    required this.icon,
    required this.color,
    required this.text,
    this.actions = const [],
  });

  final IconData icon;
  final Color color;
  final String text;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(
        PackingTokens.padding,
        PackingTokens.paddingSmall,
        PackingTokens.padding,
        0,
      ),
      padding: const EdgeInsets.symmetric(
        horizontal: PackingTokens.paddingSmall,
        vertical: 6,
      ),
      decoration: BoxDecoration(
        color: PackingTokens.card(context),
        border: Border.all(color: color),
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final label = Text(
            text,
            style: TextStyle(
              color: PackingTokens.text(context),
              fontSize: 13,
            ),
          );
          // Narrow pane: actions drop under the text instead of
          // squeezing it into a tall column.
          if (constraints.maxWidth < 460 && actions.isNotEmpty) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(icon, size: 18, color: color),
                    const SizedBox(width: PackingTokens.gap),
                    Expanded(child: label),
                  ],
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: actions,
                ),
              ],
            );
          }
          return Row(
            children: [
              Icon(icon, size: 18, color: color),
              const SizedBox(width: PackingTokens.gap),
              Expanded(child: label),
              ...actions,
            ],
          );
        },
      ),
    );
  }
}

/// Conflict review: each parked entry with Retry / Discard. Discard
/// is an explicit human decision — the engine never drops work.
Future<void> showSyncConflicts(
  BuildContext context,
  PackingSyncService service,
) {
  return showDialog<void>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: const Text('Sync conflicts'),
      content: StreamBuilder<PackingSyncStatus>(
        stream: service.statusStream,
        initialData: service.status,
        builder: (context, snapshot) {
          final conflicts = snapshot.data?.conflicts ?? const <OutboxEntry>[];
          if (conflicts.isEmpty) {
            return const Text('No conflicts left.');
          }
          return SizedBox(
            width: 420,
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.sizeOf(context).height * 0.65,
              ),
              child: ListView.separated(
              shrinkWrap: true,
              itemCount: conflicts.length,
              separatorBuilder: (_, _) => const Divider(height: 16),
              itemBuilder: (context, index) {
                final entry = conflicts[index];
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${_kindLabel(entry.kind)} — order ${entry.orderId}',
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      (entry.lastError ?? '').replaceFirst('Conflict: ', ''),
                      style: TextStyle(
                        color: PackingTokens.mutedText(context),
                        fontSize: 13,
                      ),
                    ),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        TextButton(
                          onPressed: () => service.discardConflict(entry),
                          child: const Text('Discard'),
                        ),
                        TextButton(
                          onPressed: () => service.retryConflict(entry),
                          child: const Text('Retry'),
                        ),
                      ],
                    ),
                  ],
                );
              },
              ),
            ),
          );
        },
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(),
          child: const Text('Close'),
        ),
      ],
    ),
  );
}

String _kindLabel(String kind) => switch (kind) {
  PackingMutationKind.pack => 'Pack',
  PackingMutationKind.hold => 'Hold',
  PackingMutationKind.scan => 'Scan',
  _ => kind,
};
