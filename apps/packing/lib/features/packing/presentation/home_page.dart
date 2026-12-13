/// Home hub (v2): today's stats, the big "Scan sticker" entry, the
/// printer status, a queue summary, and the module tiles.
///
/// The module tiles are the modules this app flavour registers AND
/// the user may enter (permission + package checked in the shell).
/// A single-module app shows only its own tile.
library;

import 'dart:async';

import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:material_ui/material_ui.dart';

import '../../../app/module_registry.dart';
import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../shared/widgets/error_view.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../../../shared/widgets/desktop_content.dart';
import '../../printing/presentation/printer_settings_page.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import 'order_page.dart';
import 'packing_tokens.dart';
import 'queue_page.dart';
import 'sticker_scanner_page.dart';
import 'sync_status_banner.dart';

class HomePage extends StatefulWidget {
  const HomePage({
    super.key,
    required this.repository,
    this.printer,
    this.printerService,
    this.settingsStore,
    this.onGoToQueue,
    this.onSelectModule,
    this.modules = const <AppModuleDescriptor>[],
    this.enableCamera = true,
  });

  final PackingRepository repository;

  /// Sticker printer for orders opened from the queue summary.
  final StickerPrinter? printer;

  /// Printer connection status; null when no printer service is wired
  /// (widget tests) — the status row then reads "No printer connected".
  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;

  /// Shell callback: switch to the Queue tab.
  final VoidCallback? onGoToQueue;

  /// Shell callback: switch to another allowed module.
  final void Function(String moduleId)? onSelectModule;

  /// Allowed modules for this flavour/user (shell-filtered).
  final List<AppModuleDescriptor> modules;

  /// False in widget tests — scanner/order pages render manual input.
  final bool enableCamera;

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  late final QueueCubit _cubit;
  StreamSubscription<void>? _syncSub;

  @override
  void initState() {
    super.initState();
    _cubit = QueueCubit(widget.repository);
    _cubit.load();
    // Revalidate online after reconnect/resume/manual sync.
    _syncSub = widget.repository.syncService?.syncCompleted.listen((_) {
      if (mounted) _cubit.refresh();
    });
  }

  @override
  void dispose() {
    _syncSub?.cancel();
    _cubit.close();
    super.dispose();
  }

  Future<void> _openOrder(QueueItem item) async {
    final opened = await _cubit.openOrder(item.id);
    if (opened == null || !mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => OrderPage(
          order: opened,
          repository: widget.repository,
          printer: widget.printer,
          enableCamera: widget.enableCamera,
        ),
      ),
    );
    if (mounted) _cubit.refresh();
  }

  Future<void> _openScanner() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => StickerScannerPage(
          repository: widget.repository,
          printer: widget.printer,
          enableCamera: widget.enableCamera,
        ),
      ),
    );
    if (mounted) _cubit.refresh();
  }

  @override
  Widget build(BuildContext context) {
    return BlocProvider.value(
      value: _cubit,
      child: Scaffold(
        backgroundColor: PackingTokens.background(context),
        appBar: AppBar(title: const Text('EcoMate')),
        body: BlocBuilder<QueueCubit, QueueState>(
          builder: (context, state) {
            if (state.status == QueueStatus.error &&
                state.orders.isEmpty &&
                state.errorMessage != null) {
              return ErrorView(
                message: state.errorMessage!,
                onRetry: () => _cubit.refresh(),
              );
            }
            final service = widget.printerService;
            final printerName = service?.currentPrinter?.name;
            final connected = service?.isConnected ?? false;
            final modules = widget.modules;
            return RefreshIndicator(
              onRefresh: () => _cubit.refresh(),
              child: ListView(
                padding: EdgeInsets.fromLTRB(
                  PackingTokens.padding + desktopGutter(context),
                  PackingTokens.padding,
                  PackingTokens.padding + desktopGutter(context),
                  PackingTokens.padding,
                ),
                children: [
                  if (state.isStale) ...[
                    StaleDataBanner(cachedAt: state.cachedAt),
                    const SizedBox(height: PackingTokens.padding),
                  ],
                  SyncStatusBanner(service: widget.repository.syncService),
                  _StatsCard(stats: state.stats),
                  const SizedBox(height: PackingTokens.padding),
                  SizedBox(
                    height: PackingTokens.homeScanButtonHeight,
                    width: double.infinity,
                    child: ElevatedButton.icon(
                      icon: const Icon(Icons.qr_code_scanner, size: 20),
                      label: const Text('Scan sticker'),
                      style: ElevatedButton.styleFrom(
                        backgroundColor: PackingTokens.primary(context),
                        foregroundColor: Colors.white,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(
                            PackingTokens.radius,
                          ),
                        ),
                      ),
                      onPressed: _openScanner,
                    ),
                  ),
                  const SizedBox(height: PackingTokens.padding),
                  _PrinterStatusCard(
                    connected: connected,
                    printerName: printerName,
                    onSettings: service == null || widget.settingsStore == null
                        ? null
                        : () {
                            Navigator.of(context).push(
                              MaterialPageRoute<void>(
                                builder: (_) => PrinterSettingsPage(
                                  printerService: service,
                                  settingsStore: widget.settingsStore!,
                                ),
                              ),
                            );
                          },
                  ),
                  const SizedBox(height: PackingTokens.padding),
                  _SectionTitle(
                    title: 'Queue (${state.total})',
                    actionLabel: 'See all',
                    onAction: widget.onGoToQueue,
                  ),
                  const SizedBox(height: PackingTokens.gap),
                  if (state.status == QueueStatus.loading &&
                      state.orders.isEmpty)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 24),
                      child: Center(
                        child: EcoMateLoader(size: EcoMateLoader.large),
                      ),
                    )
                  else if (state.orders.isEmpty)
                    Text(
                      'Queue is empty.',
                      style: TextStyle(color: PackingTokens.mutedText(context)),
                    )
                  else
                    ...state.orders
                        .take(3)
                        .map(
                          (item) => _QueueSummaryRow(
                            item: item,
                            onTap: () => _openOrder(item),
                          ),
                        ),
                  const SizedBox(height: PackingTokens.padding),
                  const _SectionTitle(title: 'Modules'),
                  const SizedBox(height: PackingTokens.gap),
                  ...modules.map(
                    (module) => Padding(
                      padding: const EdgeInsets.only(bottom: PackingTokens.gap),
                      child: _ModuleTile(
                        module: module,
                        live: true,
                        onTap: module.id == 'packing'
                            ? widget.onGoToQueue
                            : () => widget.onSelectModule?.call(module.id),
                      ),
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}

class _StatsCard extends StatelessWidget {
  const _StatsCard({required this.stats});

  final PackingStats stats;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          vertical: PackingTokens.padding,
          horizontal: PackingTokens.padding,
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.spaceAround,
          children: [
            _Stat(label: 'Packed', value: stats.packed),
            _Stat(label: 'Held', value: stats.held),
            _Stat(label: 'Queue', value: stats.pending),
          ],
        ),
      ),
    );
  }
}

class _Stat extends StatelessWidget {
  const _Stat({required this.label, required this.value});

  final String label;
  final int value;

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          '$value',
          style: TextStyle(
            fontWeight: FontWeight.bold,
            fontSize: 18,
            color: PackingTokens.text(context),
          ),
        ),
        Text(label, style: TextStyle(color: PackingTokens.mutedText(context))),
      ],
    );
  }
}

class _PrinterStatusCard extends StatelessWidget {
  const _PrinterStatusCard({
    required this.connected,
    required this.printerName,
    required this.onSettings,
  });

  final bool connected;
  final String? printerName;
  final VoidCallback? onSettings;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: ListTile(
        leading: Icon(
          Icons.print_outlined,
          color: connected
              ? PackingTokens.success
              : PackingTokens.mutedText(context),
        ),
        title: Text(connected ? 'Printer connected' : 'No printer connected'),
        subtitle: Text(
          connected
              ? (printerName ?? 'Connected printer')
              : 'Connect a printer to print stickers.',
          style: TextStyle(color: PackingTokens.mutedText(context)),
        ),
        trailing: onSettings == null
            ? null
            : TextButton(onPressed: onSettings, child: const Text('Settings')),
      ),
    );
  }
}

class _SectionTitle extends StatelessWidget {
  const _SectionTitle({required this.title, this.actionLabel, this.onAction});

  final String title;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Expanded(
          child: Text(
            title,
            style: TextStyle(
              fontWeight: FontWeight.bold,
              color: PackingTokens.text(context),
            ),
          ),
        ),
        if (actionLabel != null && onAction != null)
          TextButton(onPressed: onAction, child: Text(actionLabel!)),
      ],
    );
  }
}

class _QueueSummaryRow extends StatelessWidget {
  const _QueueSummaryRow({required this.item, required this.onTap});

  final QueueItem item;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      margin: const EdgeInsets.only(bottom: PackingTokens.gap),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: ListTile(
        title: Text(item.displayId),
        subtitle: Text(
          '${item.customerName} · ${item.totalItems} item'
          '${item.totalItems == 1 ? '' : 's'}',
        ),
        trailing: const Icon(Icons.chevron_right, size: 20),
        onTap: onTap,
      ),
    );
  }
}

/// One allowed-module tile.
class _ModuleTile extends StatelessWidget {
  const _ModuleTile({required this.module, required this.live, this.onTap});

  final AppModuleDescriptor module;
  final bool live;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: ListTile(
        leading: Icon(module.icon, color: PackingTokens.primary(context)),
        title: Text(module.title),
        trailing: const Icon(Icons.chevron_right, size: 20),
        onTap: live ? onTap : null,
      ),
    );
  }
}
