// Small widgets for the printer settings page. No business logic here:
// every button forwards its intent to [PrinterSettingsCubit].
//
// Sizes mirror ARCH §7 (42 px primary button, 38 px text field, 4 px
// radius) and must move into `design_tokens.dart` when the theme slice
// lands; colours come from Theme.of(context).

import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/l10n/app_strings.dart';
import '../../../core/printing/sticker_printer.dart';
import 'printer_settings_cubit.dart';

/// ARCH §7 sizes (single definition point until `design_tokens.dart`
/// lands).
abstract final class PrinterSizes {
  static const double buttonHeight = 42;
  static const double fieldHeight = 38;
  static const double radius = 4;
  static const double sectionGap = 16;
  static const double cardPadding = 12;
}

class SectionTitle extends StatelessWidget {
  const SectionTitle(this.label, {super.key});

  final String label;

  @override
  Widget build(BuildContext context) {
    return Text(label, style: Theme.of(context).textTheme.titleMedium);
  }
}

class MessageBanner extends StatelessWidget {
  const MessageBanner({required this.message, this.isError = false, super.key});

  final String message;
  final bool isError;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(PrinterSizes.cardPadding),
      decoration: BoxDecoration(
        color: isError ? colors.errorContainer : colors.secondaryContainer,
        borderRadius: BorderRadius.circular(PrinterSizes.radius),
      ),
      child: Text(
        message,
        style: TextStyle(
          color: isError
              ? colors.onErrorContainer
              : colors.onSecondaryContainer,
        ),
      ),
    );
  }
}

class SavedPrinterCard extends StatelessWidget {
  const SavedPrinterCard({required this.state, super.key});

  final PrinterSettingsState state;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final saved = state.savedPrinter;
    return Card(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PrinterSizes.radius),
      ),
      child: Padding(
        padding: const EdgeInsets.all(PrinterSizes.cardPadding),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    context.strings.savedPrinter,
                    style: theme.textTheme.titleMedium,
                  ),
                ),
                ConnectionChip(state: state),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              saved == null
                  ? context.strings.noPrinterSaved
                  : '${saved.name} (${_typeLabel(context, saved.type)})',
              style: theme.textTheme.bodyMedium,
            ),
            if (saved != null) ...[
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: state.isConnected || state.isBusy
                          ? null
                          : () => context
                              .read<PrinterSettingsCubit>()
                              .connectToSaved(),
                      style: OutlinedButton.styleFrom(
                        minimumSize:
                            const Size(0, PrinterSizes.buttonHeight),
                        shape: RoundedRectangleBorder(
                          borderRadius:
                              BorderRadius.circular(PrinterSizes.radius),
                        ),
                      ),
                      child: Text(context.strings.connect),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: OutlinedButton(
                      onPressed: state.isConnected
                          ? () => context
                              .read<PrinterSettingsCubit>()
                              .disconnect()
                          : null,
                      style: OutlinedButton.styleFrom(
                        minimumSize:
                            const Size(0, PrinterSizes.buttonHeight),
                        shape: RoundedRectangleBorder(
                          borderRadius:
                              BorderRadius.circular(PrinterSizes.radius),
                        ),
                      ),
                      child: Text(context.strings.disconnect),
                    ),
                  ),
                  const SizedBox(width: 8),
                  TextButton(
                    onPressed: state.isBusy
                        ? null
                        : () => context
                            .read<PrinterSettingsCubit>()
                            .clearDefault(),
                    child: Text(context.strings.forget),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }

  static String _typeLabel(BuildContext context, PrinterType type) {
    final strings = context.strings;
    switch (type) {
      case PrinterType.ble:
        return strings.bluetoothLe;
      case PrinterType.classic:
        return strings.bluetoothClassic;
      case PrinterType.network:
        return strings.wifi;
    }
  }
}

class ConnectionChip extends StatelessWidget {
  const ConnectionChip({required this.state, super.key});

  final PrinterSettingsState state;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final connected = state.isConnected;
    final strings = context.strings;
    final label = switch (state.connectionState) {
      PrinterConnectionState.connected => strings.connected,
      PrinterConnectionState.connecting => strings.connecting,
      PrinterConnectionState.error => strings.errorLabel,
      PrinterConnectionState.disconnected => strings.disconnected,
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: connected
            ? colors.primaryContainer
            : colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(PrinterSizes.radius),
      ),
      child: Text(
        label,
        style: TextStyle(
          color: connected
              ? colors.onPrimaryContainer
              : colors.onSurfaceVariant,
        ),
      ),
    );
  }
}

class PrinterTile extends StatelessWidget {
  const PrinterTile({
    required this.printer,
    required this.isConnected,
    required this.onTap,
    super.key,
  });

  final DiscoveredPrinter printer;
  final bool isConnected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Card(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PrinterSizes.radius),
      ),
      child: ListTile(
        title: Text(printer.name),
        subtitle: Text(switch (printer.type) {
          PrinterType.ble => context.strings.bluetoothLe,
          PrinterType.classic => context.strings.bluetoothClassic,
          PrinterType.network => context.strings.wifi,
        }),
        trailing: isConnected
            ? Icon(Icons.check_circle,
                color: Theme.of(context).colorScheme.primary)
            : const Icon(Icons.chevron_right),
        onTap: onTap,
      ),
    );
  }
}

/// iOS cannot reach generic Bluetooth Classic (SPP) printers at all —
/// an Apple platform limit, not an app bug — so Classic printers are
/// never listed on iOS; use a BLE or Wi-Fi printer instead.
class IosClassicNote extends StatelessWidget {
  const IosClassicNote({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(PrinterSizes.cardPadding),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(PrinterSizes.radius),
      ),
      child: Text(
        context.strings.iosClassicNote,
        style: theme.textTheme.bodyMedium,
      ),
    );
  }
}
