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
import '../../../shared/widgets/brand_mark.dart';
import '../../printing/presentation/printer_settings_page.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import 'help_page.dart';
import 'order_page.dart';
import 'packing_tokens.dart';

enum QueueStatus { initial, loading, loaded, error }

class QueueState extends Equatable {
  const QueueState({
    this.status = QueueStatus.initial,
    this.orders = const [],
    this.total = 0,
    this.stats = const PackingStats(packed: 0, held: 0, pending: 0),
    this.history = const [],
    this.search = '',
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
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
      lockBlockedOrderId:
          clearLock ? null : (lockBlockedOrderId ?? this.lockBlockedOrderId),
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
        errorMessage,
        lockBlockedOrderId,
        lockMessage,
      ];
}

class QueueCubit extends Cubit<QueueState> {
  QueueCubit(this.repository) : super(const QueueState());

  final PackingRepository repository;

  /// Load queue + stats + history. Keeps old data visible on refresh.
  Future<void> load({String? search}) async {
    final query = search ?? state.search;
    emit(state.copyWith(status: QueueStatus.loading, search: query));
    try {
      final results = await Future.wait([
        repository.getQueue(search: query.isEmpty ? null : query),
        repository.getStats(),
        repository.getHistory(),
      ]);
      final queue = results[0] as QueueResult;
      final stats = results[1] as PackingStats;
      final history = results[2] as List<HistoryEntry>;
      emit(
        state.copyWith(
          status: QueueStatus.loaded,
          orders: queue.orders,
          total: queue.total,
          stats: stats,
          history: history,
          clearError: true,
          clearLock: true,
        ),
      );
    } on ApiException catch (error) {
      emit(
        state.copyWith(
          status: QueueStatus.error,
          errorMessage: error.message,
        ),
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
        emit(
          state.copyWith(errorMessage: 'Order $trimmed not found.'),
        );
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
          state.copyWith(
            lockBlockedOrderId: id,
            lockMessage: error.message,
          ),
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
  });

  final PackingRepository repository;

  /// Injected sticker printer (the real one lives in the printing slice).
  final StickerPrinter? printer;

  /// Test/embedding hook: called with the opened order in addition to
  /// the default navigation to [OrderPage].
  final void Function(QueueItem order)? onOrderOpened;

  /// False in widget tests — the order page renders manual input only.
  final bool enableCamera;

  @override
  State<QueuePage> createState() => _QueuePageState();
}

class _QueuePageState extends State<QueuePage>
    with SingleTickerProviderStateMixin {
  late final QueueCubit _cubit;
  late final TabController _tabs;
  final TextEditingController _searchController = TextEditingController();
  Timer? _refreshTimer;

  @override
  void initState() {
    super.initState();
    _cubit = QueueCubit(widget.repository);
    _tabs = TabController(length: 3, vsync: this);
    _cubit.load();
    // Queue poll: 15 s (admin `hooks.ts`).
    _refreshTimer = Timer.periodic(
      const Duration(seconds: 15),
      (_) {
        if (mounted) _cubit.refresh();
      },
    );
  }

  @override
  void dispose() {
    _refreshTimer?.cancel();
    _tabs.dispose();
    _searchController.dispose();
    _cubit.close();
    super.dispose();
  }

  Future<void> _openOrder(QueueItem item) async {
    final opened = await _cubit.openOrder(item.id);
    if (opened == null || !mounted) return;
    widget.onOrderOpened?.call(opened);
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
    // Back from the order page: the queue may have changed.
    if (mounted) _cubit.refresh();
  }

  Future<void> _submitSearch() async {
    final code = _searchController.text.trim();
    if (code.isEmpty) return;
    final opened = await _cubit.openByCode(code);
    if (opened == null || !mounted) return;
    _searchController.clear();
    widget.onOrderOpened?.call(opened);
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

  @override
  Widget build(BuildContext context) {
    return BlocProvider.value(
      value: _cubit,
      child: Scaffold(
        backgroundColor: PackingTokens.background(context),
        appBar: AppBar(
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
                      settingsStore: GetIt.instance<PrinterSettingsStore>(),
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
            return Column(
              children: [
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
                if (state.errorMessage != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: PackingTokens.padding,
                    ),
                    child: Text(
                      state.errorMessage!,
                      style: const TextStyle(color: PackingTokens.danger),
                    ),
                  ),
                Expanded(
                  child: TabBarView(
                    controller: _tabs,
                    children: [
                      _QueueTab(
                        state: state,
                        onOpen: _openOrder,
                        onRefresh: () => _cubit.refresh(),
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
              ],
            );
          },
        ),
      ),
    );
  }

  Future<void> _openOrderFromHistory(HistoryEntry entry) async {
    final opened = await _cubit.openOrder(entry.id);
    if (opened == null || !mounted) return;
    widget.onOrderOpened?.call(opened);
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
        Text(
          label,
          style: TextStyle(color: PackingTokens.mutedText(context)),
        ),
      ],
    );
  }
}

class _QueueTab extends StatelessWidget {
  const _QueueTab({
    required this.state,
    required this.onOpen,
    required this.onRefresh,
  });

  final QueueState state;
  final Future<void> Function(QueueItem item) onOpen;
  final Future<void> Function() onRefresh;

  @override
  Widget build(BuildContext context) {
    if (state.status == QueueStatus.loading && state.orders.isEmpty) {
      return const Center(child: EcoMateLoader(size: EcoMateLoader.large));
    }
    if (state.orders.isEmpty) {
      return const Center(child: Text('Queue is empty.'));
    }
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: ListView(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: PackingTokens.padding,
              vertical: PackingTokens.paddingSmall,
            ),
            child: Text(
              'Showing ${state.orders.length} of ${state.total}',
              style: TextStyle(color: PackingTokens.mutedText(context)),
            ),
          ),
          ...state.orders.map(
            (item) => _OrderCard(
              item: item,
              lockBlocked:
                  state.lockBlockedOrderId == item.id ? state.lockMessage : null,
              onTap: () => onOpen(item),
            ),
          ),
        ],
      ),
    );
  }
}

class _OrderCard extends StatelessWidget {
  const _OrderCard({
    required this.item,
    required this.lockBlocked,
    required this.onTap,
  });

  final QueueItem item;
  final String? lockBlocked;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final lock = item.packingLock;
    return Card(
      color: PackingTokens.card(context),
      margin: const EdgeInsets.symmetric(
        horizontal: PackingTokens.padding,
        vertical: PackingTokens.paddingSmall / 2,
      ),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(PackingTokens.radius),
        child: Padding(
          padding: const EdgeInsets.all(PackingTokens.padding),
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
                  _StatusChip(
                    label: item.statusName,
                    color: _colorFromHex(item.statusColor),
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
