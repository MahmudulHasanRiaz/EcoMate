/// History page: Packed + My Hold lists from `getHistory`
/// (already packer-scoped server-side). Tapping a Held order re-opens it
/// (open + lock) and navigates to the order page, packable again.
library;

import 'package:equatable/equatable.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../../../shared/widgets/desktop_content.dart';
import '../../../shared/widgets/error_view.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import 'order_page.dart';
import 'packing_tokens.dart';

enum HistoryStatus { initial, loading, loaded, error }

class HistoryState extends Equatable {
  const HistoryState({
    this.status = HistoryStatus.initial,
    this.entries = const [],
    this.errorMessage,
  });

  final HistoryStatus status;
  final List<HistoryEntry> entries;
  final String? errorMessage;

  List<HistoryEntry> get packed =>
      entries.where((entry) => entry.statusName == 'Packed').toList();

  List<HistoryEntry> get held =>
      entries.where((entry) => entry.statusName == 'Packing Hold').toList();

  HistoryState copyWith({
    HistoryStatus? status,
    List<HistoryEntry>? entries,
    String? errorMessage,
    bool clearError = false,
  }) {
    return HistoryState(
      status: status ?? this.status,
      entries: entries ?? this.entries,
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
    );
  }

  @override
  List<Object?> get props => [status, entries, errorMessage];
}

class HistoryCubit extends Cubit<HistoryState> {
  HistoryCubit(this.repository) : super(const HistoryState());

  final PackingRepository repository;

  Future<void> load() async {
    emit(state.copyWith(status: HistoryStatus.loading));
    try {
      final entries = await repository.getHistory();
      emit(
        state.copyWith(
          status: HistoryStatus.loaded,
          entries: entries,
          clearError: true,
        ),
      );
    } on ApiException catch (error) {
      emit(
        state.copyWith(
          status: HistoryStatus.error,
          errorMessage: error.localizedMessage,
        ),
      );
    }
  }
}

class HistoryPage extends StatefulWidget {
  const HistoryPage({
    super.key,
    required this.repository,
    this.printer,
    this.enableCamera = true,
    this.embedded = false,
    this.initialTab = 0,
    this.openInPane = false,
    this.onOrderOpened,
    this.onBeforeOpen,
    this.activeOrderId,
  });

  final PackingRepository repository;
  final StickerPrinter? printer;

  /// False in widget tests — the order page renders manual input only.
  final bool enableCamera;

  /// True when hosted as a shell tab (My Hold / Done): no AppBar and
  /// no tab bar — just the one list [initialTab] selects.
  final bool embedded;

  /// List to show first (0 Packed, 1 My Hold).
  final int initialTab;

  /// Desktop master-detail: report the re-opened held order to the
  /// shell pane instead of pushing a full-screen route (Build 11).
  final bool openInPane;
  final void Function(QueueItem order)? onOrderOpened;
  final Future<bool> Function()? onBeforeOpen;
  final String? activeOrderId;

  @override
  State<HistoryPage> createState() => _HistoryPageState();
}

class _HistoryPageState extends State<HistoryPage>
    with SingleTickerProviderStateMixin {
  late final HistoryCubit _cubit;
  late final TabController _tabs;

  @override
  void initState() {
    super.initState();
    _cubit = HistoryCubit(widget.repository);
    _tabs = TabController(
      length: widget.embedded ? 1 : 2,
      vsync: this,
      initialIndex: widget.embedded ? 0 : widget.initialTab.clamp(0, 1),
    );
    _cubit.load();
  }

  @override
  void dispose() {
    _tabs.dispose();
    _cubit.close();
    super.dispose();
  }

  Future<void> _reopen(HistoryEntry entry) async {
    if (entry.id != widget.activeOrderId &&
        widget.onBeforeOpen != null &&
        !await widget.onBeforeOpen!()) {
      return;
    }
    try {
      final order = await widget.repository.openOrder(entry.id);
      if (!mounted) return;
      if (widget.openInPane) {
        widget.onOrderOpened?.call(order);
        return;
      }
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => OrderPage(
            order: order,
            repository: widget.repository,
            printer: widget.printer,
            enableCamera: widget.enableCamera,
          ),
        ),
      );
      if (mounted) _cubit.load();
    } on ApiException catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error.localizedMessage)));
    }
  }

  @override
  Widget build(BuildContext context) {
    return BlocProvider.value(
      value: _cubit,
      child: Scaffold(
        backgroundColor: PackingTokens.background(context),
        appBar: widget.embedded
            ? null
            : AppBar(
                title: Text(context.strings.history),
                bottom: TabBar(
                  controller: _tabs,
                  labelColor: PackingTokens.primary(context),
                  tabs: [
                    Tab(text: context.strings.packed),
                    Tab(text: context.strings.myHold),
                  ],
                ),
              ),
        body: BlocBuilder<HistoryCubit, HistoryState>(
          builder: (context, state) {
            if (state.status == HistoryStatus.loading &&
                state.entries.isEmpty) {
              return const Center(
                child: EcoMateLoader(size: EcoMateLoader.large),
              );
            }
            if (state.errorMessage != null && state.entries.isEmpty) {
              return ErrorView(
                message: state.errorMessage!,
                onRetry: () => _cubit.load(),
              );
            }
            if (widget.embedded) {
              final entries = widget.initialTab == 1
                  ? state.held
                  : state.packed;
              return _EntriesList(
                entries: entries,
                emptyText: widget.initialTab == 1
                    ? context.strings.noHeldOrders
                    : context.strings.noPackedOrders,
                onTap: widget.initialTab == 1 ? _reopen : null,
              );
            }
            return TabBarView(
              controller: _tabs,
              children: [
                _EntriesList(
                  entries: state.packed,
                  emptyText: context.strings.noPackedOrders,
                  onTap: null,
                ),
                _EntriesList(
                  entries: state.held,
                  emptyText: context.strings.noHeldOrders,
                  onTap: _reopen,
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

class _EntriesList extends StatelessWidget {
  const _EntriesList({
    required this.entries,
    required this.emptyText,
    required this.onTap,
  });

  final List<HistoryEntry> entries;
  final String emptyText;

  /// Null for Packed (read-only); set for Held (tap re-opens the order).
  final Future<void> Function(HistoryEntry entry)? onTap;

  @override
  Widget build(BuildContext context) {
    if (entries.isEmpty) {
      return Center(child: Text(emptyText));
    }
    return LayoutBuilder(
      builder: (context, constraints) => RefreshIndicator(
      onRefresh: () => context.read<HistoryCubit>().load(),
      child: ListView.builder(
        padding: EdgeInsets.symmetric(
          horizontal: desktopGutterForWidth(constraints.maxWidth),
        ),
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
              trailing: Text(entry.statusName),
              onTap: onTap == null ? null : () => onTap!(entry),
            ),
          );
        },
      ),
      ),
    );
  }
}
