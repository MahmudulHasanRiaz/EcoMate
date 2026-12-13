/// Queue page: three tabs — Scan (queue), Packed, Held (My Hold) — plus
/// a stats strip, a 15 s auto-refresh and a search/type-order-ID field.
///
/// The Scan tab lists `Confirmed` + `Packing Hold` orders, oldest first,
/// with the total count ("showing X of Y"). Tapping an order opens it
/// (locks it server-side) and navigates to the order page. A lock held
/// by another packer is shown inline on the card ("being packed by X");
/// opening such an order is blocked by the server (409) and surfaced
/// inline instead of navigating.
library;

import 'dart:async';

import 'package:equatable/equatable.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:get_it/get_it.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../core/scanning/keyboard_wedge.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/error_view.dart';
import '../../printing/presentation/printer_settings_page.dart';
import '../data/order_sticker.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import 'help_page.dart';
import 'order_page.dart';
import 'packing_tokens.dart';
import 'sync_status_banner.dart';

enum QueueStatus { initial, loading, loaded, error }

class QueueState extends Equatable {
  const QueueState({
    this.status = QueueStatus.initial,
    this.orders = const [],
    this.total = 0,
    this.stats = const PackingStats(packed: 0, held: 0, pending: 0),
    this.history = const [],
    this.search = '',
    this.isStale = false,
    this.cachedAt,
    this.errorMessage,
    this.lockBlockedOrderId,
    this.lockMessage,
  });

  final QueueStatus status;
  final List<QueueItem> orders;

  /// Total matches server-side (the page is capped at 100).
  final int total;
  final PackingStats stats;

  /// Packer-scoped history (Packed + My Hold).
  final List<HistoryEntry> history;
  final String search;

  /// True when queue/stats came from cache after an online failure.
  /// Rendered as an explicit stale banner — never as live data.
  final bool isStale;
  final DateTime? cachedAt;
  final String? errorMessage;

  /// Order id whose open was refused with a 409 lock error, if any.
  final String? lockBlockedOrderId;
  final String? lockMessage;

  List<HistoryEntry> get packedHistory =>
      history.where((entry) => entry.statusName == 'Packed').toList();

  List<HistoryEntry> get heldHistory =>
      history.where((entry) => entry.statusName == 'Packing Hold').toList();

  QueueState copyWith({
    QueueStatus? status,
    List<QueueItem>? orders,
    int? total,
    PackingStats? stats,
    List<HistoryEntry>? history,
    String? search,
    bool? isStale,
    DateTime? cachedAt,
    bool clearCachedAt = false,
    String? errorMessage,
    String? lockBlockedOrderId,
    String? lockMessage,
    bool clearError = false,
    bool clearLock = false,
  }) {
    return QueueState(
      status: status ?? this.status,
      orders: orders ?? this.orders,
      total: total ?? this.total,
      stats: stats ?? this.stats,
      history: history ?? this.history,
      search: search ?? this.search,
      isStale: isStale ?? this.isStale,
      cachedAt: clearCachedAt ? null : (cachedAt ?? this.cachedAt),
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
      lockBlockedOrderId: clearLock
          ? null
          : (lockBlockedOrderId ?? this.lockBlockedOrderId),
      lockMessage: clearLock ? null : (lockMessage ?? this.lockMessage),
    );
  }

  @override
  List<Object?> get props => [
    status,
    orders,
    total,
    stats,
    history,
    search,
    isStale,
    cachedAt,
    errorMessage,
    lockBlockedOrderId,
    lockMessage,
  ];
}

class QueueCubit extends Cubit<QueueState> {
  QueueCubit(this.repository) : super(const QueueState());

  final PackingRepository repository;

  /// Load queue + stats + history, online first (repository falls
  /// back to stale-labelled cache only on connectivity failure).
  /// Keeps old data visible on refresh; stats/history failures keep
  /// the previous values instead of blanking the whole screen.
  Future<void> load({String? search}) async {
    final query = search ?? state.search;
    emit(state.copyWith(status: QueueStatus.loading, search: query));
    try {
      final queue = await repository.getQueue(
        search: query.isEmpty ? null : query,
      );
      PackingStats? stats;
      List<HistoryEntry>? history;
      try {
        stats = await repository.getStats();
      } on ApiException {
        stats = null; // keep previous; queue stale flag still shows
      }
      try {
        history = await repository.getHistory();
      } on ApiException {
        history = null;
      }
      emit(
        state.copyWith(
          status: QueueStatus.loaded,
          orders: queue.orders,
          total: queue.total,
          stats: stats ?? state.stats,
          history: history ?? state.history,
          isStale: queue.isStale || (stats?.isStale ?? false),
          cachedAt: queue.cachedAt,
          clearCachedAt: !queue.isStale,
          clearError: true,
          clearLock: true,
        ),
      );
    } on ApiException catch (error) {
      emit(
        state.copyWith(status: QueueStatus.error, errorMessage: error.message),
      );
    }
  }

  Future<void> refresh() => load();

  /// Manual order-ID entry: check, then open. Returns the opened order,
  /// or null when the code does not resolve (error surfaced in state).
  Future<QueueItem?> openByCode(String code) async {
    final trimmed = code.trim();
    if (trimmed.isEmpty) return null;
    try {
      final check = await repository.checkOrder(trimmed);
      if (!check.exists || check.id == null) {
        emit(state.copyWith(errorMessage: 'Order $trimmed not found.'));
        return null;
      }
      return await openOrder(check.id!);
    } on ApiException catch (error) {
      emit(state.copyWith(errorMessage: error.message));
      return null;
    }
  }

  /// Open + lock an order. Returns null when the server refuses (e.g.
  /// 409 lock held by another packer — shown inline, no navigation).
  Future<QueueItem?> openOrder(String id) async {
    try {
      final order = await repository.openOrder(id);
      emit(state.copyWith(clearLock: true, clearError: true));
      return order;
    } on ApiException catch (error) {
      if (error.statusCode == 409) {
        emit(
          state.copyWith(lockBlockedOrderId: id, lockMessage: error.message),
        );
      } else {
        emit(state.copyWith(errorMessage: error.message));
      }
      return null;
    }
  }
}

class QueuePage extends StatefulWidget {
  const QueuePage({
    super.key,
    required this.repository,
    this.printer,
    this.onOrderOpened,
    this.enableCamera = true,
    this.embedded = false,
    this.openInPane = false,
    this.initialTab = 0,
    this.wedgeEnabled = true,
    this.activeOrderId,
    this.onBeforeOpen,
  });

  final PackingRepository repository;

  /// Injected sticker printer (the real one lives in the printing slice).
  final StickerPrinter? printer;

  /// Test/embedding hook: called with the opened order in addition to
  /// the default navigation to [OrderPage].
  final void Function(QueueItem order)? onOrderOpened;

  /// False in widget tests — the order page renders manual input only.
  final bool enableCamera;

  /// True when hosted as the shell's Queue tab: no AppBar and no tab
  /// bar — just the Scan list (the shell owns the nav).
  final bool embedded;

  /// Desktop master-detail: report the opened order through
  /// [onOrderOpened] and let the HOST render the detail pane — no
  /// Navigator push. The host owns the pane's lifecycle.
  final bool openInPane;

  /// Tab to show first (0 Scan, 1 Packed, 2 Held). Ignored when
  /// [embedded] is true (always the Scan list).
  final int initialTab;

  /// Master-detail: while the detail pane is open its wedge listener
  /// owns scans (SKU verify). The queue listener must be off, or every
  /// scan fires twice (open-order + verify).
  final bool wedgeEnabled;

  /// Order currently open in the detail pane — highlighted in the list.
  final String? activeOrderId;

  /// Host leave-veto, run BEFORE opening (locking) another order.
  /// Returning false aborts the open; nothing is locked.
  final Future<bool> Function()? onBeforeOpen;

  @override
  State<QueuePage> createState() => _QueuePageState();
}

class _QueuePageState extends State<QueuePage>
    with SingleTickerProviderStateMixin {
  late final QueueCubit _cubit;
  late final TabController _tabs;
  StreamSubscription<void>? _syncSub;
  final TextEditingController _searchController = TextEditingController();
  Timer? _refreshTimer;

  /// Batch sticker printing (sticker-first prep): select orders, print
  /// their stickers, carry them to the packing bench.
  bool _selectMode = false;
  final Set<String> _selected = <String>{};
  bool _printingStickers = false;
  String? _printResult;

  @override
  void initState() {
    super.initState();
    _cubit = QueueCubit(widget.repository);
    _tabs = TabController(
      length: widget.embedded ? 1 : 3,
      vsync: this,
      initialIndex: widget.embedded ? 0 : widget.initialTab.clamp(0, 2),
    );
    _cubit.load();
    // Queue poll: 15 s while this screen is mounted (admin `hooks.ts`
    // cadence) — online-first revalidation, cheap single queue call.
    _refreshTimer = Timer.periodic(const Duration(seconds: 15), (_) {
      if (mounted) _cubit.refresh();
    });
    // After any sync run (reconnect/resume/manual) revalidate online.
    _syncSub = widget.repository.syncService?.syncCompleted.listen((_) {
      if (mounted) _cubit.refresh();
    });
  }

  @override
  void dispose() {
    _syncSub?.cancel();
    _refreshTimer?.cancel();
    _tabs.dispose();
    _searchController.dispose();
    _cubit.close();
    super.dispose();
  }

  Future<void> _openOrder(
    QueueItem item, {
    PackEntry entry = PackEntry.list,
  }) async {
    if (item.id != widget.activeOrderId &&
        widget.onBeforeOpen != null &&
        !await widget.onBeforeOpen!()) {
      return;
    }
    final opened = await _cubit.openOrder(item.id);
    if (opened == null || !mounted) return;
    await _hostOrOpen(opened, entry: entry);
  }

  /// Shared finish for every open path (list tap, search submit, wedge
  /// scan): hand the order to the host pane on desktop, or push the
  /// full order page on mobile; refresh after returning.
  Future<void> _hostOrOpen(
    QueueItem opened, {
    PackEntry entry = PackEntry.list,
  }) async {
    widget.onOrderOpened?.call(opened);
    if (widget.openInPane) return;
    if (!mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => OrderPage(
          order: opened,
          repository: widget.repository,
          printer: widget.printer,
          enableCamera: widget.enableCamera,
          entry: entry,
        ),
      ),
    );
    // Back from the order page: the queue may have changed.
    if (mounted) _cubit.refresh();
  }

  /// Batch-print stickers for the selected orders (sticker-first prep
  /// step). Best effort per order: a failed print never blocks the
  /// others, and the result is reported in full — never a silent loss.
  Future<void> _printSelected() async {
    final printer = widget.printer;
    if (printer == null || _selected.isEmpty || _printingStickers) return;
    setState(() => _printingStickers = true);
    var printed = 0;
    var failed = 0;
    final orders = _cubit.state.orders
        .where((order) => _selected.contains(order.id))
        .toList();
    for (final order in orders) {
      try {
        await printer.printSticker(orderStickerDataFromQueueItem(order));
        printed++;
      } catch (_) {
        failed++;
      }
    }
    if (!mounted) return;
    setState(() {
      _printingStickers = false;
      _selectMode = false;
      _selected.clear();
      _printResult = failed == 0
          ? 'Printed $printed sticker${printed == 1 ? '' : 's'}.'
          : 'Printed $printed of ${orders.length} stickers — '
                '$failed failed. Check the printer and try again.';
    });
  }

  Future<void> _submitSearch() async {
    final code = _searchController.text.trim();
    if (code.isEmpty) return;
    if (widget.onBeforeOpen != null && !await widget.onBeforeOpen!()) {
      return;
    }
    _searchController.clear();
    final opened = await _cubit.openByCode(code);
    if (opened == null || !mounted) return;
    await _hostOrOpen(opened);
  }

  /// Wedge scan commit — same funnel as the search submit (order
  /// reference lookup → open), just without the text field.
  Future<void> _handleWedgeScan(String code) async {
    if (!mounted) return;
    if (widget.onBeforeOpen != null && !await widget.onBeforeOpen!()) {
      return;
    }
    final opened = await _cubit.openByCode(code);
    if (opened == null || !mounted) return;
    await _hostOrOpen(opened);
  }

  @override
  Widget build(BuildContext context) {
    return WedgeScanListener(
      enabled: widget.wedgeEnabled,
      onScan: _handleWedgeScan,
      child: BlocProvider.value(
      value: _cubit,
      child: Scaffold(
        backgroundColor: PackingTokens.background(context),
        appBar: widget.embedded
            ? null
            : AppBar(
                title: const Text('Packing'),
                actions: [
                  IconButton(
                    icon: const Icon(Icons.print_outlined, size: 20),
                    tooltip: 'Printer settings',
                    onPressed: () {
                      Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) => PrinterSettingsPage(
                            printerService: GetIt.instance<PrinterService>(),
                            settingsStore:
                                GetIt.instance<PrinterSettingsStore>(),
                          ),
                        ),
                      );
                    },
                  ),
                  IconButton(
                    icon: const Icon(Icons.help_outline, size: 20),
                    tooltip: 'Help',
                    onPressed: () {
                      Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) => const HelpPage(),
                        ),
                      );
                    },
                  ),
                ],
                bottom: TabBar(
                  controller: _tabs,
                  labelColor: PackingTokens.primary(context),
                  tabs: const [
                    Tab(text: 'Scan'),
                    Tab(text: 'Packed'),
                    Tab(text: 'Held'),
                  ],
                ),
              ),
        body: BlocBuilder<QueueCubit, QueueState>(
          builder: (context, state) {
            // A failed load with nothing to show is a full error state
            // with retry — never a bare "Queue is empty" on an error.
            if (state.status == QueueStatus.error &&
                state.orders.isEmpty &&
                state.errorMessage != null) {
              return ErrorView(
                message: state.errorMessage!,
                onRetry: () => _cubit.refresh(),
              );
            }
            return Column(
              children: [
                if (state.isStale) StaleDataBanner(cachedAt: state.cachedAt),
                SyncStatusBanner(service: widget.repository.syncService),
                _StatsStrip(stats: state.stats),
                Padding(
                  padding: const EdgeInsets.all(PackingTokens.padding),
                  child: SizedBox(
                    height: PackingTokens.fieldHeight,
                    child: TextField(
                      controller: _searchController,
                      style: const TextStyle(
                        fontSize: PackingTokens.fieldFontSize,
                      ),
                      decoration: InputDecoration(
                        hintText: 'Type order ID (e.g. ORD-261129-0001)',
                        prefixIcon: const Icon(Icons.search, size: 20),
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: PackingTokens.padding,
                        ),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(
                            PackingTokens.radius,
                          ),
                        ),
                      ),
                      textInputAction: TextInputAction.search,
                      onSubmitted: (_) => _submitSearch(),
                    ),
                  ),
                ),
                if (state.errorMessage != null &&
                    state.status != QueueStatus.error)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: PackingTokens.padding,
                    ),
                    child: Text(
                      state.errorMessage!,
                      style: const TextStyle(color: PackingTokens.danger),
                    ),
                  ),
                if (_printResult != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: PackingTokens.padding,
                    ),
                    child: Text(
                      _printResult!,
                      style: TextStyle(
                        color:
                            _printResult!.startsWith('Printed ') &&
                                !_printResult!.contains('failed')
                            ? PackingTokens.success
                            : PackingTokens.danger,
                      ),
                    ),
                  ),
                Expanded(
                  child: widget.embedded
                      ? _QueueTab(
                          state: state,
                          onOpen: _openOrder,
                          onRefresh: () => _cubit.refresh(),
                          activeOrderId: widget.activeOrderId,
                          selectMode: _selectMode,
                          selected: _selected,
                          onToggleSelect: (item) {
                            setState(() {
                              if (_selected.contains(item.id)) {
                                _selected.remove(item.id);
                              } else {
                                _selected.add(item.id);
                              }
                            });
                          },
                          onToggleSelectMode: widget.printer == null
                              ? null
                              : () => setState(() {
                                  _selectMode = !_selectMode;
                                  if (!_selectMode) _selected.clear();
                                }),
                        )
                      : TabBarView(
                          controller: _tabs,
                          children: [
                            _QueueTab(
                              state: state,
                              onOpen: _openOrder,
                              onRefresh: () => _cubit.refresh(),
                              activeOrderId: widget.activeOrderId,
                          selectMode: _selectMode,
                              selected: _selected,
                              onToggleSelect: (item) {
                                setState(() {
                                  if (_selected.contains(item.id)) {
                                    _selected.remove(item.id);
                                  } else {
                                    _selected.add(item.id);
                                  }
                                });
                              },
                              onToggleSelectMode: widget.printer == null
                                  ? null
                                  : () => setState(() {
                                      _selectMode = !_selectMode;
                                      if (!_selectMode) _selected.clear();
                                    }),
                            ),
                            _HistoryTab(
                              entries: state.packedHistory,
                              emptyText: 'No packed orders yet.',
                              onOpen: null,
                            ),
                            _HistoryTab(
                              entries: state.heldHistory,
                              emptyText: 'No held orders.',
                              onOpen: _openOrderFromHistory,
                            ),
                          ],
                        ),
                ),
                if (_selectMode)
                  Padding(
                    padding: const EdgeInsets.all(PackingTokens.padding),
                    child: Row(
                      children: [
                        TextButton(
                          onPressed: () => setState(() {
                            _selectMode = false;
                            _selected.clear();
                          }),
                          child: const Text('Cancel'),
                        ),
                        const SizedBox(width: PackingTokens.gap),
                        Expanded(
                          child: SizedBox(
                            height: PackingTokens.buttonHeight,
                            child: ElevatedButton(
                              style: ElevatedButton.styleFrom(
                                backgroundColor: PackingTokens.primary(context),
                                foregroundColor: Colors.white,
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(
                                    PackingTokens.radius,
                                  ),
                                ),
                              ),
                              onPressed: _printingStickers || _selected.isEmpty
                                  ? null
                                  : _printSelected,
                              child: Text(
                                _printingStickers
                                    ? 'Printing…'
                                    : 'Print ${_selected.length} sticker'
                                          '${_selected.length == 1 ? '' : 's'}',
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            );
          },
        ),
      ),
      ),
    );
  }

  Future<void> _openOrderFromHistory(HistoryEntry entry) async {
    final opened = await _cubit.openOrder(entry.id);
    if (opened == null || !mounted) return;
    await _hostOrOpen(opened);
  }
}

class _StatsStrip extends StatelessWidget {
  const _StatsStrip({required this.stats});

  final PackingStats stats;

  @override
  Widget build(BuildContext context) {
    return Container(
      color: PackingTokens.card(context),
      padding: const EdgeInsets.symmetric(
        vertical: PackingTokens.paddingSmall,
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

class _QueueTab extends StatelessWidget {
  const _QueueTab({
    required this.state,
    required this.onOpen,
    required this.onRefresh,
    this.selectMode = false,
    this.activeOrderId,
    this.selected = const <String>{},
    this.onToggleSelect,
    this.onToggleSelectMode,
  });

  final QueueState state;
  final Future<void> Function(QueueItem item) onOpen;
  final Future<void> Function() onRefresh;

  /// Batch sticker printing: when true the cards show checkboxes and
  /// tapping toggles selection instead of opening the order.
  final bool selectMode;
  final String? activeOrderId;
  final Set<String> selected;
  final void Function(QueueItem item)? onToggleSelect;

  /// Toggles selection mode (wired by the parent's "Print stickers"
  /// control). Null hides the control (no printer paired).
  final VoidCallback? onToggleSelectMode;

  @override
  Widget build(BuildContext context) {
    if (state.status == QueueStatus.loading && state.orders.isEmpty) {
      return const Center(child: EcoMateLoader(size: EcoMateLoader.large));
    }
    if (state.orders.isEmpty) {
      if (state.search.isNotEmpty) {
        return EmptyState(
          message: 'No orders match "${state.search}".',
          icon: Icons.search_off_outlined,
        );
      }
      return EmptyState(
        message: 'Queue is empty.',
        icon: Icons.inventory_2_outlined,
        action: OutlinedButton(
          onPressed: onRefresh,
          child: const Text('Refresh'),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: Scrollbar(
        child: ListView.builder(
        itemCount: state.orders.length + 1,
        itemBuilder: (context, index) {
          if (index == 0) {
            return Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: PackingTokens.padding,
              vertical: PackingTokens.paddingSmall,
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    'Showing ${state.orders.length} of ${state.total}',
                    style: TextStyle(color: PackingTokens.mutedText(context)),
                  ),
                ),
                if (onToggleSelectMode != null)
                  TextButton(
                    onPressed: onToggleSelectMode,
                    child: Text(selectMode ? 'Done' : 'Print stickers'),
                  ),
              ],
            ),
            );
          }
          final item = state.orders[index - 1];
          return _OrderCard(
            item: item,
            isActive: item.id == activeOrderId,
            lockBlocked: state.lockBlockedOrderId == item.id
                ? state.lockMessage
                : null,
            selected: selected.contains(item.id),
            onTap: selectMode
                ? () => onToggleSelect?.call(item)
                : () => onOpen(item),
            onToggleSelect: selectMode
                ? () => onToggleSelect?.call(item)
                : null,
          );
        },
        ),
      ),
    );
  }
}

class _OrderCard extends StatelessWidget {
  const _OrderCard({
    required this.item,
    required this.lockBlocked,
    required this.onTap,
    this.selected = false,
    this.isActive = false,
    this.onToggleSelect,
  });

  final QueueItem item;
  final String? lockBlocked;
  final VoidCallback onTap;

  /// Batch-print selection state.
  final bool selected;

  /// Open in the desktop detail pane right now.
  final bool isActive;
  final VoidCallback? onToggleSelect;

  @override
  Widget build(BuildContext context) {
    final lock = item.packingLock;
    return Card(
      color: isActive
          ? PackingTokens.primary(context).withValues(alpha: 0.08)
          : PackingTokens.card(context),
      margin: const EdgeInsets.symmetric(
        horizontal: PackingTokens.padding,
        vertical: PackingTokens.paddingSmall / 2,
      ),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
        side: isActive
            ? BorderSide(color: PackingTokens.primary(context))
            : BorderSide.none,
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(PackingTokens.radius),
        child: Padding(
          padding: const EdgeInsets.all(PackingTokens.padding),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (onToggleSelect != null)
                Padding(
                  padding: const EdgeInsets.only(right: PackingTokens.gap),
                  child: Checkbox(
                    value: selected,
                    onChanged: (_) => onToggleSelect!(),
                  ),
                ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            item.displayId,
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: PackingTokens.text(context),
                            ),
                          ),
                        ),
                        Flexible(
                          child: _StatusChip(
                            label: item.statusName,
                            color: _colorFromHex(item.statusColor),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      item.customerName,
                      style: TextStyle(color: PackingTokens.text(context)),
                    ),
                    Text(
                      '${item.totalItems} item${item.totalItems == 1 ? '' : 's'}',
                      style: TextStyle(color: PackingTokens.mutedText(context)),
                    ),
                    if (lock != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text(
                          'Being packed by ${lock.packerName}',
                          style: const TextStyle(color: PackingTokens.warning),
                        ),
                      ),
                    if (lockBlocked != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text(
                          lockBlocked!,
                          style: const TextStyle(color: PackingTokens.danger),
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(color: color, fontSize: 12),
      ),
    );
  }
}

class _HistoryTab extends StatelessWidget {
  const _HistoryTab({
    required this.entries,
    required this.emptyText,
    required this.onOpen,
  });

  final List<HistoryEntry> entries;
  final String emptyText;

  /// Null for Packed (read-only); set for Held (tap re-opens the order).
  final Future<void> Function(HistoryEntry entry)? onOpen;

  @override
  Widget build(BuildContext context) {
    if (entries.isEmpty) {
      return Center(child: Text(emptyText));
    }
    return ListView.builder(
      itemCount: entries.length,
      itemBuilder: (context, index) {
        final entry = entries[index];
        return Card(
          color: PackingTokens.card(context),
          margin: const EdgeInsets.symmetric(
            horizontal: PackingTokens.padding,
            vertical: PackingTokens.paddingSmall / 2,
          ),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(PackingTokens.radius),
          ),
          child: ListTile(
            title: Text(entry.displayId),
            subtitle: Text(entry.packerName),
            trailing: _StatusChip(
              label: entry.statusName,
              color: _colorFromHex(entry.statusColor),
            ),
            onTap: onOpen == null ? null : () => onOpen!(entry),
          ),
        );
      },
    );
  }
}

Color _colorFromHex(String hex) {
  final cleaned = hex.replaceFirst('#', '');
  final value = int.tryParse(cleaned, radix: 16);
  if (value == null) return Colors.grey;
  if (cleaned.length == 6) return Color(0xFF000000 | value);
  return Color(value);
}
