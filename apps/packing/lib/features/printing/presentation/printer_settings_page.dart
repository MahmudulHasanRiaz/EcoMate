// Printer settings page: scan for BLE printers, add a network printer
// by IP, pick the default, and print a test page.
//
// Colours come from Theme.of(context) (the token-driven ThemeData owned
// by `core/theme/` — see ARCHITECTURE.md §7), never from literals here.
// Sizes live in [PrinterSizes] (`printer_settings_widgets.dart`) and
// mirror ARCH §7 exactly (42 px primary button, 38 px text field,
// 4 px radius); they must move into `design_tokens.dart` when the theme
// slice lands.
//
// No business logic lives in this file: every intent goes to
// [PrinterSettingsCubit].

import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb;
import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../../../shared/widgets/desktop_content.dart';
import 'printer_settings_cubit.dart';
import 'printer_settings_widgets.dart';

class PrinterSettingsPage extends StatelessWidget {
  const PrinterSettingsPage({
    required this.printerService,
    required this.settingsStore,
    super.key,
  });

  final PrinterService printerService;
  final PrinterSettingsStore settingsStore;

  @override
  Widget build(BuildContext context) {
    return BlocProvider<PrinterSettingsCubit>(
      create: (_) => PrinterSettingsCubit(
        printerService: printerService,
        settingsStore: settingsStore,
      )..load(),
      child: const _PrinterSettingsView(),
    );
  }
}

class _PrinterSettingsView extends StatefulWidget {
  const _PrinterSettingsView();

  @override
  State<_PrinterSettingsView> createState() => _PrinterSettingsViewState();
}

class _PrinterSettingsViewState extends State<_PrinterSettingsView> {
  final TextEditingController _ipController = TextEditingController();

  @override
  void dispose() {
    _ipController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Printer settings')),
      body: BlocBuilder<PrinterSettingsCubit, PrinterSettingsState>(
        builder: (context, state) {
          return ListView(
            padding: EdgeInsets.fromLTRB(
              PrinterSizes.sectionGap + desktopGutter(context),
              PrinterSizes.sectionGap,
              PrinterSizes.sectionGap + desktopGutter(context),
              PrinterSizes.sectionGap,
            ),
            children: [
              if (state.error != null)
                MessageBanner(message: state.error!, isError: true),
              if (state.notice != null)
                MessageBanner(message: state.notice!),
              SavedPrinterCard(state: state),
              const SizedBox(height: PrinterSizes.sectionGap),
              if (_bleScanSupported) ...[
              const SectionTitle('Discovered printers'),
              const SizedBox(height: 8),
              if (state.discovered.isEmpty && !state.isScanning)
                Text(
                  'No printers found yet. Tap "Scan for printers".',
                  style: theme.textTheme.bodyMedium,
                ),
              for (final printer in state.discovered)
                PrinterTile(
                  printer: printer,
                  isConnected: state.connectedPrinter?.id == printer.id &&
                      state.isConnected,
                  onTap: () => context
                      .read<PrinterSettingsCubit>()
                      .selectPrinter(printer),
                ),
              const SizedBox(height: 12),
              SizedBox(
                height: PrinterSizes.buttonHeight,
                width: double.infinity,
                child: FilledButton(
                  onPressed: state.isScanning
                      ? null
                      : () => context.read<PrinterSettingsCubit>().scan(),
                  style: FilledButton.styleFrom(
                    shape: RoundedRectangleBorder(
                      borderRadius:
                          BorderRadius.circular(PrinterSizes.radius),
                    ),
                  ),
                  child: state.isScanning
                      ? const EcoMateLoader(size: 18, white: true)
                      : const Text('Scan for printers'),
                ),
              ),
              ] else ...[
                const SectionTitle('Bluetooth printers'),
                const SizedBox(height: 8),
                Text(
                  'Bluetooth printer discovery is not available on '
                  'Windows in this app. Use a network (Wi-Fi/Ethernet) '
                  'printer below.',
                  style: theme.textTheme.bodyMedium,
                ),
              ],
              const SizedBox(height: PrinterSizes.sectionGap),
              const SectionTitle('Network printer (Wi-Fi)'),
              const SizedBox(height: 8),
              SizedBox(
                height: PrinterSizes.fieldHeight,
                child: TextField(
                  controller: _ipController,
                  keyboardType: TextInputType.number,
                  textInputAction: TextInputAction.done,
                  onSubmitted: (value) => context
                      .read<PrinterSettingsCubit>()
                      .addNetworkPrinter(value),
                  style: const TextStyle(fontSize: 16),
                  decoration: const InputDecoration(
                    hintText: '192.168.1.50 or 192.168.1.50:9100',
                    contentPadding: EdgeInsets.symmetric(horizontal: 12),
                  ),
                ),
              ),
              const SizedBox(height: 8),
              SizedBox(
                height: PrinterSizes.buttonHeight,
                width: double.infinity,
                child: OutlinedButton(
                  onPressed: state.isBusy
                      ? null
                      : () => context
                          .read<PrinterSettingsCubit>()
                          .addNetworkPrinter(_ipController.text),
                  style: OutlinedButton.styleFrom(
                    shape: RoundedRectangleBorder(
                      borderRadius:
                          BorderRadius.circular(PrinterSizes.radius),
                    ),
                  ),
                  child: const Text('Add & connect'),
                ),
              ),
              const SizedBox(height: PrinterSizes.sectionGap),
              SizedBox(
                height: PrinterSizes.buttonHeight,
                width: double.infinity,
                child: FilledButton(
                  onPressed: state.isConnected && !state.isBusy
                      ? () => context
                          .read<PrinterSettingsCubit>()
                          .printTestPage()
                      : null,
                  style: FilledButton.styleFrom(
                    shape: RoundedRectangleBorder(
                      borderRadius:
                          BorderRadius.circular(PrinterSizes.radius),
                    ),
                  ),
                  child: state.isBusy
                      ? const EcoMateLoader(size: 18, white: true)
                      : const Text('Print test page'),
                ),
              ),
              if (_showIosClassicNote) ...[
                const SizedBox(height: PrinterSizes.sectionGap),
                const IosClassicNote(),
              ],
            ],
          );
        },
      ),
    );
  }

  /// iOS cannot reach generic Bluetooth Classic (SPP) printers at all —
  /// an Apple platform limit, not an app bug — so Classic printers are
  /// never listed on iOS; use a BLE or Wi-Fi printer instead.
  static bool get _showIosClassicNote =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS;

  /// flutter_blue_plus (pinned 1.36.8) ships Android/iOS/macOS/Linux/
  /// web implementations — no Windows. Never offer a scan that can
  /// only fail there; network printing is the Windows path.
  static bool get _bleScanSupported =>
      kIsWeb || defaultTargetPlatform != TargetPlatform.windows;
}
