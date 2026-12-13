/// More tab: settings + support + session rows for the packing app.
///
/// Rows only appear when their capability is wired (printer settings
/// need a printer service + store; switch store / sign out need an
/// [AuthRepository]) — a missing capability hides its row instead of
/// opening a dead screen.
library;

import 'package:material_ui/material_ui.dart';

import '../../../core/auth/auth_repository.dart';
import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../core/utils/app_version.dart';
import '../../printing/presentation/printer_settings_page.dart';
import '../../../shared/widgets/desktop_content.dart';
import '../data/packing_sync.dart';
import 'help_page.dart';
import 'packing_tokens.dart';
import 'sync_status_banner.dart';

class MorePage extends StatelessWidget {
  const MorePage({
    super.key,
    this.printerService,
    this.settingsStore,
    this.authRepository,
    this.syncService,
  });

  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;

  /// Online-first outbox sync; null hides the sync rows.
  final PackingSyncService? syncService;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(title: const Text('More')),
      body: ListView(
        padding: EdgeInsets.symmetric(horizontal: desktopGutter(context)),
        children: [
          if (syncService != null) _SyncSection(service: syncService!),

          if (printerService != null && settingsStore != null)
            ListTile(
              leading: const Icon(Icons.print_outlined),
              title: const Text('Printer settings'),
              trailing: const Icon(Icons.chevron_right, size: 20),
              onTap: () {
                Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => PrinterSettingsPage(
                      printerService: printerService!,
                      settingsStore: settingsStore!,
                    ),
                  ),
                );
              },
            ),
          ListTile(
            leading: const Icon(Icons.help_outline),
            title: const Text('Help'),
            trailing: const Icon(Icons.chevron_right, size: 20),
            onTap: () {
              Navigator.of(
                context,
              ).push(MaterialPageRoute<void>(builder: (_) => const HelpPage()));
            },
          ),
          if (authRepository != null) ...[
            ListTile(
              leading: const Icon(Icons.store_outlined),
              title: const Text('Switch store'),
              trailing: const Icon(Icons.chevron_right, size: 20),
              onTap: () {
                Navigator.of(context).pushNamed(
                  '/orgs',
                  arguments: const <String, dynamic>{'switching': true},
                );
              },
            ),
            ListTile(
              leading: const Icon(Icons.logout_outlined),
              title: const Text('Sign out'),
              onTap: () async {
                final signOut = await showDialog<bool>(
                  context: context,
                  builder: (dialogContext) => AlertDialog(
                    title: const Text('Sign out?'),
                    content: const Text(
                      'You will need to sign in again to pack orders.',
                    ),
                    actions: [
                      TextButton(
                        onPressed: () => Navigator.of(dialogContext).pop(false),
                        child: const Text('Cancel'),
                      ),
                      TextButton(
                        onPressed: () => Navigator.of(dialogContext).pop(true),
                        child: const Text('Sign out'),
                      ),
                    ],
                  ),
                );
                if (signOut == true && context.mounted) {
                  await authRepository!.signOut();
                  if (context.mounted) {
                    Navigator.of(context).pushReplacementNamed('/login');
                  }
                }
              },
            ),
          ],
          const Divider(),
          Padding(
            padding: const EdgeInsets.all(PackingTokens.padding),
            child: Text(
              AppVersion.label,
              style: TextStyle(color: PackingTokens.mutedText(context)),
            ),
          ),
        ],
      ),
    );
  }
}

/// Sync status + manual retry + conflict review (More tab).
class _SyncSection extends StatelessWidget {
  const _SyncSection({required this.service});

  final PackingSyncService service;

  @override
  Widget build(BuildContext context) {
    return StreamBuilder<PackingSyncStatus>(
      stream: service.statusStream,
      initialData: service.status,
      builder: (context, snapshot) {
        final status = snapshot.data ?? service.status;
        final subtitle = status.authPaused
            ? 'Session expired — sign in again to sync queued work'
            : status.pendingCount > 0
            ? '${status.pendingCount} change'
                  '${status.pendingCount == 1 ? '' : 's'} pending sync'
            : status.conflicts.isNotEmpty
            ? '${status.conflicts.length} conflict'
                  '${status.conflicts.length == 1 ? '' : 's'} need review'
            : status.exhaustedCount > 0
            ? '${status.exhaustedCount} change'
                  '${status.exhaustedCount == 1 ? '' : 's'} could not sync'
            : 'All changes synced';
        return Column(
          children: [
            ListTile(
              leading: const Icon(Icons.sync_outlined),
              title: const Text('Sync'),
              subtitle: Text(subtitle),
              trailing: TextButton(
                onPressed: status.isSyncing
                    ? null
                    : () => service.retryExhausted(),
                child: Text(status.isSyncing ? 'Syncing…' : 'Sync now'),
              ),
            ),
            if (status.conflicts.isNotEmpty)
              ListTile(
                leading: const Icon(
                  Icons.error_outline,
                  color: PackingTokens.danger,
                ),
                title: const Text('Review sync conflicts'),
                trailing: const Icon(Icons.chevron_right, size: 20),
                onTap: () => showSyncConflicts(context, service),
              ),
            const Divider(),
          ],
        );
      },
    );
  }
}
