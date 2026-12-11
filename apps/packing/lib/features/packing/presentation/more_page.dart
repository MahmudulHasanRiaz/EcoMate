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
import 'help_page.dart';
import 'packing_tokens.dart';

class MorePage extends StatelessWidget {
  const MorePage({
    super.key,
    this.printerService,
    this.settingsStore,
    this.authRepository,
  });

  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(title: const Text('More')),
      body: ListView(
        children: [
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
