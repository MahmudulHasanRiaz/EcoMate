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
import '../../../core/l10n/app_strings.dart';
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
    this.openInPane = false,
    this.onOrderOpened,
    this.onBeforeOpen,
    this.activeOrderId,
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

  /// Desktop master-detail: report the opened order to the shell
  /// pane instead of pushing a full-screen route (Build 11).
  final bool openInPane;
  final void Function(QueueItem order)? onOrderOpened;

  /// Shell leave-veto before opening another order in the pane.
  final Future<bool> Function()? onBeforeOpen;

  /// Order currently open in the pane.
  final String? activeOrderId;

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
    if (item.id != widget.activeOrderId &&
        widget.onBeforeOpen != null &&
        !await widget.onBeforeOpen!()) {
      return;
    }
    final opened = await _cubit.openOrder(item.id);
    if (opened == null || !mounted) return;
    if (widget.openInPane) {
      widget.onOrderOpened?.call(opened);
      return;
    }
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
        appBar: AppBar(title: const AppBrandTitle('EcoMate')),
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
            return LayoutBuilder(
              builder: (context, constraints) => RefreshIndicator(
              onRefresh: () => _cubit.refresh(),
              child: ListView(
                padding: EdgeInsets.fromLTRB(
                  PackingTokens.padding +
                      desktopGutterForWidth(constraints.maxWidth),
                  PackingTokens.padding,
                  PackingTokens.padding +
                      desktopGutterForWidth(constraints.maxWidth),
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
                      label: Text(context.strings.scanSticker),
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
                    title: context.strings.queueCountTitle(state.total),
                    actionLabel: context.strings.seeAll,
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
                      context.strings.queueEmpty,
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
                  _SectionTitle(title: context.strings.modules),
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
            Expanded(
              child: _Stat(label: context.strings.packed, value: stats.packed),
            ),
            Expanded(
              child: _Stat(label: context.strings.held, value: stats.held),
            ),
            Expanded(
              child: _Stat(label: context.strings.assignedToMe, value: stats.pending),
            ),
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
          context.strings.numText(value),
          style: TextStyle(
            fontWeight: FontWeight.bold,
            fontSize: 18,
            color: PackingTokens.text(context),
          ),
        ),
        Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          textAlign: TextAlign.center,
          style: TextStyle(color: PackingTokens.mutedText(context)),
        ),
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
        title: Text(
          connected
              ? context.strings.printerConnected
              : context.strings.noPrinterConnected,
        ),
        subtitle: Text(
          connected
              ? (printerName ?? context.strings.connectedPrinter)
              : context.strings.connectPrinterHint,
          style: TextStyle(color: PackingTokens.mutedText(context)),
        ),
        trailing: onSettings == null
            ? null
            : TextButton(onPressed: onSettings, child: Text(context.strings.settings)),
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
          context.strings.customerItemsLine(
            item.customerName,
            item.totalItems,
          ),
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
        title: Text(context.strings.moduleTitle(module.id, module.title)),
        trailing: const Icon(Icons.chevron_right, size: 20),
        onTap: live ? onTap : null,
      ),
    );
  }
}
