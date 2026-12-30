/// More tab: settings + support + session rows for the packing app.
///
/// Rows only appear when their capability is wired (printer settings
/// need a printer service + store; switch organization / sign out need an
/// [AuthRepository]) — a missing capability hides its row instead of
/// opening a dead screen.
library;

import 'package:material_ui/material_ui.dart';

import '../../../app/app_flavor.dart';
import '../../../core/auth/auth_repository.dart';
import '../../update/app_update.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../core/utils/app_version.dart';
import '../../printing/presentation/printer_settings_page.dart';
import '../../../shared/widgets/desktop_content.dart';
import '../../../shared/widgets/language_switch.dart';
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
      appBar: AppBar(title: Text(context.strings.more)),
      body: LayoutBuilder(
        builder: (context, constraints) => ListView(
        padding: EdgeInsets.symmetric(
          horizontal: desktopGutterForWidth(constraints.maxWidth),
        ),
        children: [
          if (syncService != null) _SyncSection(service: syncService!),
          ListTile(
            leading: const Icon(Icons.language_outlined),
            title: Text(context.strings.languageTitle),
            trailing: const LanguageSwitch(),
          ),
          const Divider(),
          const AppUpdateTile(flavor: AppFlavor.packing),
          const Divider(),

          if (printerService != null && settingsStore != null)
            ListTile(
              leading: const Icon(Icons.print_outlined),
              title: Text(context.strings.printerSettings),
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
            title: Text(context.strings.help),
            trailing: const Icon(Icons.chevron_right, size: 20),
            onTap: () {
              Navigator.of(
                context,
              ).push(MaterialPageRoute<void>(builder: (_) => const HelpPage()));
            },
          ),
          if (authRepository != null) ...[
            ListTile(
              leading: const Icon(Icons.business_outlined),
              title: Text(context.strings.switchOrganization),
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
              title: Text(context.strings.signOut),
              onTap: () async {
                final signOut = await showDialog<bool>(
                  context: context,
                  builder: (dialogContext) => AlertDialog(
                    title: Text(context.strings.signOutTitle),
                    content: Text(context.strings.signOutMessage),
                    actions: [
                      TextButton(
                        onPressed: () => Navigator.of(dialogContext).pop(false),
                        child: Text(context.strings.cancel),
                      ),
                      TextButton(
                        onPressed: () => Navigator.of(dialogContext).pop(true),
                        child: Text(context.strings.signOut),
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
        final strings = context.strings;
        final subtitle = status.authPaused
            ? strings.sessionExpiredSync
            : status.pendingCount > 0
            ? strings.changesPendingSync(status.pendingCount)
            : status.conflicts.isNotEmpty
            ? strings.conflictsNeedReview(status.conflicts.length)
            : status.exhaustedCount > 0
            ? strings.changesCouldNotSync(status.exhaustedCount)
            : strings.allChangesSynced;
        return Column(
          children: [
            ListTile(
              leading: const Icon(Icons.sync_outlined),
              title: Text(context.strings.sync),
              subtitle: Text(subtitle),
              trailing: TextButton(
                onPressed: status.isSyncing
                    ? null
                    : () => service.retryExhausted(),
                child: Text(
                  status.isSyncing
                      ? context.strings.syncing
                      : context.strings.syncNow,
                ),
              ),
            ),
            if (status.conflicts.isNotEmpty)
              ListTile(
                leading: const Icon(
                  Icons.error_outline,
                  color: PackingTokens.danger,
                ),
                title: Text(context.strings.reviewSyncConflicts),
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
