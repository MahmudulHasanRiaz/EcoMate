/// Order page: pick list + scan view + Pack / Hold.
///
/// The Pack button is DISABLED until [VerifyChecklist.isAllVerified]
/// (the core gating rule — enforced in the UI here AND on the server,
/// which requires `allVerified` when scan events exist). Strict Scan
/// blocks tap-to-verify; Manual allows tap increment (toggle back to 0
/// when full). Default mode is `strict_scan`.
///
/// Entry decides the finish (v2 dual flow):
/// - [PackEntry.list] — the order came from the queue list: the sticker
///   prints at finish (best effort) and the page auto-advances to the
///   next queue order, as before.
/// - [PackEntry.sticker] — the order came from a scanned sticker: the
///   sticker is already in hand, so nothing prints at finish; the page
///   pops back to the scanner (camera stays open) and a Reprint button
///   covers a damaged/lost sticker.
///
/// Back releases the lock (failure ignored) — but only after the packer
/// confirms when items are already verified, so a half-packed order is
/// never abandoned by an accidental swipe.
library;

import 'dart:async';

import 'package:equatable/equatable.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/l10n/locale_controller.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../core/scanning/keyboard_wedge.dart';
import '../../../core/scanning/scan_matcher.dart';
import '../../../core/scanning/scan_router.dart';
import '../../../shared/widgets/brand_mark.dart';
import '../data/order_sticker.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import '../data/packing_sync.dart' show MutationOutcome;
import '../domain/verify_checklist.dart';
import 'hold_sheet.dart';
import 'packing_tokens.dart';
import 'sync_status_banner.dart';
import 'scan_view.dart';

/// `strict_scan` (default) or `manual_allowed` — sent to `markDone`.
typedef VerificationMode = String;

/// How the order was opened — decides the finish (v2 dual flow).
/// `list`: picked from the queue → print the sticker at finish.
/// `sticker`: opened by scanning its sticker → the sticker is already
/// in hand, so nothing prints at finish (Reprint covers a lost one).
enum PackEntry { list, sticker }

const String strictScanMode = 'strict_scan';
const String manualAllowedMode = 'manual_allowed';

enum OrderFeedbackKind { wrongSku, alreadyComplete, scanned, warning, info }

class OrderState extends Equatable {
  const OrderState({
    required this.order,
    this.verified = const {},
    this.verificationMode = strictScanMode,
    this.currentIndex = 0,
    this.isPacking = false,
    this.isHolding = false,
    this.feedback,
    this.feedbackKind,
    this.feedbackSeq = 0,
    this.printNotice,
    this.shouldPop = false,
    this.packed = false,
    this.errorMessage,
  });

  final QueueItem order;

  /// Snapshot of the checklist (itemId → verified qty).
  final Map<String, int> verified;
  final VerificationMode verificationMode;

  /// Pick-list highlight (auto-advances 450 ms after an item completes).
  final int currentIndex;
  final bool isPacking;
  final bool isHolding;

  /// One-shot user feedback; [feedbackSeq] bumps on every new message so
  /// the listener reacts even to a repeated message.
  final String? feedback;
  final OrderFeedbackKind? feedbackKind;
  final int feedbackSeq;

  /// Set when the pack succeeded but the sticker did not print.
  final String? printNotice;
  final bool shouldPop;

  /// True once this order was packed (the pop result the scanner page
  /// reads to know it may show "scan the next sticker").
  final bool packed;
  final String? errorMessage;

  int verifiedQty(String itemId) => verified[itemId] ?? 0;

  bool get isAllVerified =>
      order.items.every((item) => verifiedQty(item.id) >= item.quantity);

  int get verifiedCount =>
      order.items.fold(0, (sum, item) => sum + verifiedQty(item.id));

  int get totalCount => order.items.fold(0, (sum, item) => sum + item.quantity);

  OrderState copyWith({
    QueueItem? order,
    Map<String, int>? verified,
    VerificationMode? verificationMode,
    int? currentIndex,
    bool? isPacking,
    bool? isHolding,
    String? feedback,
    OrderFeedbackKind? feedbackKind,
    int? feedbackSeq,
    String? printNotice,
    bool? shouldPop,
    bool? packed,
    String? errorMessage,
    bool clearFeedback = false,
    bool clearPrintNotice = false,
    bool clearError = false,
  }) {
    return OrderState(
      order: order ?? this.order,
      verified: verified ?? this.verified,
      verificationMode: verificationMode ?? this.verificationMode,
      currentIndex: currentIndex ?? this.currentIndex,
      isPacking: isPacking ?? this.isPacking,
      isHolding: isHolding ?? this.isHolding,
      feedback: clearFeedback ? null : (feedback ?? this.feedback),
      feedbackKind: clearFeedback ? null : (feedbackKind ?? this.feedbackKind),
      feedbackSeq: feedbackSeq ?? this.feedbackSeq,
      printNotice: clearPrintNotice ? null : (printNotice ?? this.printNotice),
      shouldPop: shouldPop ?? this.shouldPop,
      packed: packed ?? this.packed,
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
    );
  }

  @override
  List<Object?> get props => [
    order,
    verified,
    verificationMode,
    currentIndex,
    isPacking,
    isHolding,
    feedback,
    feedbackKind,
    feedbackSeq,
    printNotice,
    shouldPop,
    packed,
    errorMessage,
  ];
}

class OrderCubit extends Cubit<OrderState> {
  OrderCubit({
    required this.repository,
    required QueueItem order,
    this.printer,
    this.entry = PackEntry.list,
  }) : _checklist = VerifyChecklist(),
       super(OrderState(order: order));

  final PackingRepository repository;

  /// Injected sticker printer; null when no printer is paired — packing
  /// still succeeds, with a "print from Printer settings" notice.
  final StickerPrinter? printer;

  /// How the order was opened — decides the finish (see [PackEntry]).
  final PackEntry entry;

  final VerifyChecklist _checklist;
  Timer? _advanceTimer;
  bool _lockReleased = false;

  @override
  Future<void> close() {
    _advanceTimer?.cancel();
    return super.close();
  }

  void setVerificationMode(VerificationMode mode) {
    emit(
      state.copyWith(
        verificationMode: mode,
        feedback: LocaleController.instance.strings.verificationModeSet(
          mode == strictScanMode,
        ),
        feedbackKind: OrderFeedbackKind.info,
        feedbackSeq: state.feedbackSeq + 1,
      ),
    );
  }

  /// Product scan (camera or manual SKU): server-side verify, then the
  /// local checklist follows the server's answer.
  Future<void> scanProduct(String code) async {
    final order = state.order;
    try {
      final result = await repository.scan(order.id, code);
      if (!result.matched) {
        emit(
          state.copyWith(
            feedback: LocaleController.instance.strings.wrongProductSku(
              code,
            ),
            feedbackKind: OrderFeedbackKind.wrongSku,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      final itemId = result.itemId;
      final item = itemId == null
          ? null
          : order.items
                .where((candidate) => candidate.id == itemId)
                .firstOrNull;
      if (item == null) {
        emit(
          state.copyWith(
            feedback:
              LocaleController.instance.strings.scannedProductNotOnOrder,
            feedbackKind: OrderFeedbackKind.warning,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      if (result.alreadyComplete) {
        emit(
          state.copyWith(
            feedback: LocaleController.instance.strings
                .productAlreadyVerified(item.productName),
            feedbackKind: OrderFeedbackKind.alreadyComplete,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      _checklist.verifyOne(item);
      final index = order.items.indexOf(item);
      emit(
        state.copyWith(
          verified: _checklist.toMap(),
          currentIndex: index,
          feedback: LocaleController.instance.strings.verifiedProduct(
            item.productName,
          ),
          feedbackKind: OrderFeedbackKind.scanned,
          feedbackSeq: state.feedbackSeq + 1,
          clearError: true,
        ),
      );
      if (_checklist.isItemComplete(item)) {
        _scheduleAutoAdvance(index);
      }
    } on OfflineException {
      // Online attempt failed on connectivity. Local-match against
      // the open (locked-by-me) order and queue the scan for replay
      // ONLY on a local match — wrong SKUs never enter the outbox.
      // The verify is labelled pending sync, never server-confirmed;
      // if the server later rejects the queued scan it surfaces as
      // a sync conflict.
      final item = order.items
          .where((candidate) => matchesSku(candidate.sku, code))
          .firstOrNull;
      if (item == null) {
        emit(
          state.copyWith(
            feedback: LocaleController.instance.strings.wrongProductSku(
              code,
            ),
            feedbackKind: OrderFeedbackKind.wrongSku,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      if (_checklist.verifiedQty(item.id) >= item.quantity) {
        emit(
          state.copyWith(
            feedback: LocaleController.instance.strings
                .productAlreadyVerified(item.productName),
            feedbackKind: OrderFeedbackKind.alreadyComplete,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      final queued = await repository.enqueueScan(order.id, code);
      if (!queued) {
        // No outbox wiring: never fake a verify.
        emit(
          state.copyWith(
            errorMessage: LocaleController.instance.strings.offlineError,
            feedback: LocaleController.instance.strings.offlineError,
            feedbackKind: OrderFeedbackKind.warning,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      _checklist.verifyOne(item);
      final index = order.items.indexOf(item);
      emit(
        state.copyWith(
          verified: _checklist.toMap(),
          currentIndex: index,
          feedback: LocaleController.instance.strings
              .verifiedProductPendingSync(item.productName),
          // info (snackbar), not scanned (vibrate-only): the
          // pending-sync label must be visible, never silent.
          feedbackKind: OrderFeedbackKind.info,
          feedbackSeq: state.feedbackSeq + 1,
          clearError: true,
        ),
      );
      if (_checklist.isItemComplete(item)) {
        _scheduleAutoAdvance(index);
      }
    } on ApiException catch (error) {
      emit(
        state.copyWith(
          errorMessage: error.localizedMessage,
          feedback: error.localizedMessage,
          feedbackKind: OrderFeedbackKind.warning,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    }
  }

  /// Tap-to-verify. Blocked in Strict Scan; in Manual it increments and
  /// toggles back to 0 when the item is full.
  void tapVerify(QueueItemProduct item) {
    if (state.verificationMode == strictScanMode) {
      emit(
        state.copyWith(
          feedback: LocaleController.instance.strings.strictScanTapBlocked,
          feedbackKind: OrderFeedbackKind.warning,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
      return;
    }
    final current = _checklist.verifiedQty(item.id);
    final next = current >= item.quantity ? 0 : current + 1;
    _checklist.setVerified(item.id, next, quantity: item.quantity);
    final index = state.order.items.indexOf(item);
    emit(
      state.copyWith(
        verified: _checklist.toMap(),
        currentIndex: index,
        clearError: true,
      ),
    );
    if (next == item.quantity) {
      _scheduleAutoAdvance(index);
    }
  }

  void _scheduleAutoAdvance(int fromIndex) {
    _advanceTimer?.cancel();
    // Auto-advance 450 ms after the item completes (admin behaviour).
    _advanceTimer = Timer(const Duration(milliseconds: 450), () {
      if (isClosed) return;
      final items = state.order.items;
      if (fromIndex < items.length - 1) {
        emit(state.copyWith(currentIndex: fromIndex + 1));
      }
    });
  }

  /// Pack. Gated on `allVerified` in the UI AND enforced server-side.
  /// The finish depends on [entry]: list entry prints the sticker
  /// (best effort) and auto-advances to the next queue order; sticker
  /// entry prints nothing — the sticker is already in hand — and pops
  /// back to the scanner so the next sticker can be scanned at once.
  Future<void> pack() async {
    if (!state.isAllVerified || state.isPacking) return;
    emit(state.copyWith(isPacking: true, clearError: true));
    final order = state.order;
    try {
      final outcome = await repository.markDone(
        order.id,
        state.verificationMode,
      );
      final queuedOffline = outcome == MutationOutcome.queued;
      _checklist.clear();
      _lockReleased = true;

      if (entry == PackEntry.sticker) {
        emit(
          state.copyWith(
            isPacking: false,
            verified: const {},
            packed: true,
            shouldPop: true,
            feedback: queuedOffline
                ? LocaleController.instance.strings.packedOfflinePendingSync
                : state.feedback,
            feedbackKind: queuedOffline
                ? OrderFeedbackKind.info
                : state.feedbackKind,
            feedbackSeq: queuedOffline
                ? state.feedbackSeq + 1
                : state.feedbackSeq,
          ),
        );
        return;
      }

      // Print the sticker — best effort, never blocks the pack.
      String? printNotice;
      if (printer != null) {
        try {
          await printer!.printSticker(orderStickerDataFromQueueItem(order));
        } catch (_) {
          printNotice =
              LocaleController.instance.strings.packedPrintFromSettings;
        }
      } else {
        printNotice =
            LocaleController.instance.strings.packedPrintFromSettings;
      }

      // Auto-advance to the next queue order; if none, back to queue.
      // Queued offline: opening the next order needs a server lock,
      // so go back to the (cached, stale-labelled) queue instead.
      final next = queuedOffline
          ? null
          : await _openNextOrder(excludingId: order.id);
      if (next == null) {
        emit(
          state.copyWith(
            isPacking: false,
            verified: const {},
            printNotice: printNotice,
            packed: true,
            shouldPop: true,
            feedback: queuedOffline
                ? LocaleController.instance.strings.packedOfflinePendingSync
                : state.feedback,
            feedbackKind: queuedOffline
                ? OrderFeedbackKind.info
                : state.feedbackKind,
            feedbackSeq: queuedOffline
                ? state.feedbackSeq + 1
                : state.feedbackSeq,
          ),
        );
        return;
      }
      emit(
        OrderState(
          order: next,
          printNotice: printNotice,
          feedback: printNotice == null
              ? LocaleController.instance.strings.packedOrder(order.displayId)
              : null,
          feedbackKind: printNotice == null ? OrderFeedbackKind.info : null,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    } on ApiException catch (error) {
      emit(state.copyWith(isPacking: false, errorMessage: error.localizedMessage));
    }
  }

  /// Reprint the sticker for the current order (from the print notice,
  /// or the sticker-entry Reprint button when the in-hand sticker was
  /// damaged or lost).
  Future<void> reprint() async {
    final printer = this.printer;
    if (printer == null) return;
    try {
      await printer.printSticker(orderStickerDataFromQueueItem(state.order));
      emit(
        state.copyWith(
          clearPrintNotice: true,
          feedback: LocaleController.instance.strings.stickerReprinted,
          feedbackKind: OrderFeedbackKind.info,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    } catch (_) {
      emit(
        state.copyWith(
          printNotice:
              LocaleController.instance.strings.packedPrintFromSettings,
        ),
      );
    }
  }

  /// Hold. Clears the checklist; the page pops back to the queue.
  Future<void> hold(String reason, String? notes) async {
    if (state.isHolding) return;
    emit(state.copyWith(isHolding: true, clearError: true));
    try {
      final outcome = await repository.markHold(
        state.order.id,
        reason,
        notes,
      );
      _checklist.clear();
      _lockReleased = true;
      emit(
        state.copyWith(
          isHolding: false,
          verified: const {},
          shouldPop: true,
          feedback: outcome == MutationOutcome.queued
              ? LocaleController.instance.strings.holdOfflinePendingSync
              : LocaleController.instance.strings.orderPlacedOnHold,
          feedbackKind: OrderFeedbackKind.info,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    } on ApiException catch (error) {
      emit(state.copyWith(isHolding: false, errorMessage: error.localizedMessage));
    }
  }

  /// Back releases the lock. Failures are ignored by design.
  Future<void> releaseLock() async {
    if (_lockReleased) return;
    _lockReleased = true;
    try {
      await repository.releaseLock(state.order.id);
    } catch (_) {
      // Ignore — the lock expires server-side after 30 min.
    }
  }

  void clearFeedback() {
    if (state.feedback != null) {
      emit(state.copyWith(clearFeedback: true));
    }
  }

  /// Fetch the queue and open the first order that is not [excludingId].
  /// Skips orders whose lock is held by another packer (409).
  Future<QueueItem?> _openNextOrder({required String excludingId}) async {
    try {
      final queue = await repository.getQueue();
      for (final candidate in queue.orders) {
        if (candidate.id == excludingId) continue;
        try {
          return await repository.openOrder(candidate.id);
        } on ApiException catch (error) {
          if (error.statusCode == 409) continue;
          rethrow;
        }
      }
    } catch (_) {
      return null;
    }
    return null;
  }
}

class OrderPage extends StatefulWidget {
  const OrderPage({
    super.key,
    required this.order,
    required this.repository,
    this.printer,
    this.enableCamera = true,
    this.entry = PackEntry.list,
    this.embedded = false,
    this.onClose,
    this.onProgressChanged,
  });

  final QueueItem order;
  final PackingRepository repository;
  final StickerPrinter? printer;

  /// False in widget tests — renders the manual input only, no camera.
  final bool enableCamera;

  /// How the order was opened — decides the finish (see [PackEntry]).
  final PackEntry entry;

  /// Desktop master-detail: hosted in the shell's detail pane instead
  /// of a pushed route. The finish (pack/hold/close) reports through
  /// [onClose] instead of Navigator.pop; the same leave-with-verified
  /// veto applies to the pane's close action, and an unhosted removal
  /// still releases the lock best-effort.
  final bool embedded;

  /// Called when the embedded page finished (packed/held/closed).
  final VoidCallback? onClose;

  /// Reports verified progress to the pane host so section switches /
  /// opening another order can run the same leave veto as Close.
  final void Function(int verified, int total, bool packed)?
  onProgressChanged;

  @override
  State<OrderPage> createState() => _OrderPageState();
}

class _OrderPageState extends State<OrderPage> {
  late final OrderCubit _cubit;
  final MismatchToastGate _toastGate = MismatchToastGate();

  /// Set once the packer confirms leaving a half-packed order — the
  /// vetoed pop may then go through instead of looping the dialog.
  bool _leaveConfirmed = false;

  /// Set when the embedded page finished through its own close path —
  /// a plain parent-removal (section switch, window resize) releases
  /// the lock best-effort in dispose instead.
  bool _finished = false;

  @override
  void initState() {
    super.initState();
    _cubit = OrderCubit(
      repository: widget.repository,
      order: widget.order,
      printer: widget.printer,
      entry: widget.entry,
    );
  }

  @override
  void dispose() {
    // Embedded pane torn down without its own finish path (section
    // switch, window resize below the desktop breakpoint): release the
    // pack lock best-effort — releaseLock is idempotent and swallows
    // errors, and pack()/hold() already mark it released.
    if (widget.embedded && !_finished) {
      unawaited(_cubit.releaseLock());
    }
    _cubit.close();
    super.dispose();
  }

  void _showFeedback(BuildContext context, OrderState state) {
    final message = state.feedback;
    final kind = state.feedbackKind;
    if (message == null || kind == null) return;
    switch (kind) {
      case OrderFeedbackKind.wrongSku:
        // Gated: the same wrong value toasts at most once per 4 s.
        unawaited(wrongSkuVibrate());
        if (_toastGate.shouldToast(message)) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(message),
              backgroundColor: PackingTokens.danger,
            ),
          );
        }
      case OrderFeedbackKind.scanned:
        unawaited(successVibrate());
      case OrderFeedbackKind.alreadyComplete:
      case OrderFeedbackKind.warning:
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
      case OrderFeedbackKind.info:
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
    }
    _cubit.clearFeedback();
  }

  Future<void> _onHoldPressed() async {
    final submission = await showHoldSheet(
      context,
      displayId: _cubit.state.order.displayId,
    );
    if (submission == null || !mounted) return;
    await _cubit.hold(submission.reason, submission.notes);
  }

  /// Embedded-pane close: the same leave-with-verified veto as the
  /// mobile back gesture, then finish through [widget.onClose] instead
  /// of a Navigator pop.
  Future<void> _requestEmbeddedClose() async {
    if (!mounted || _finished) return;
    final state = _cubit.state;
    final canLeave =
        _leaveConfirmed || state.verifiedCount == 0 || state.packed;
    if (!canLeave) {
      final strings = context.strings;
      final leave = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(strings.leaveWithoutPackingTitle()),
          content: Text(
            strings.leaveWithoutPackingBody(
              state.verifiedCount,
              state.totalCount,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: Text(strings.stay),
            ),
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: Text(strings.leave),
            ),
          ],
        ),
      );
      if (leave != true) return;
      if (!mounted) return;
      setState(() => _leaveConfirmed = true);
    }
    await _cubit.releaseLock();
    if (!mounted || _finished) return;
    _finished = true;
    widget.onClose?.call();
  }

  @override
  Widget build(BuildContext context) {
    return WedgeScanListener(
      onScan: (code) => _cubit.scanProduct(code),
      child: BlocProvider.value(
        value: _cubit,
        child: BlocListener<OrderCubit, OrderState>(
          listenWhen: (previous, current) =>
              current.feedbackSeq != previous.feedbackSeq ||
              current.shouldPop != previous.shouldPop ||
              current.verifiedCount != previous.verifiedCount ||
              current.packed != previous.packed,
          listener: (context, state) {
            widget.onProgressChanged?.call(
              state.verifiedCount,
              state.totalCount,
              state.packed,
            );
            if (state.feedback != null) _showFeedback(context, state);
            if (state.shouldPop && mounted) {
              if (state.printNotice != null) {
                ScaffoldMessenger.of(context)
                    .showSnackBar(SnackBar(content: Text(state.printNotice!)));
              }
              if (widget.embedded) {
                // Pane host closes the detail — no Navigator pop.
                _finished = true;
                widget.onClose?.call();
                return;
              }
              // Pop result: the scanner page reads it to know the order
              // was packed (camera stays open for the next sticker).
              Navigator.of(context).pop<bool>(state.packed);
            }
          },
          child: BlocBuilder<OrderCubit, OrderState>(
            builder: (context, state) {
              final scaffold = _buildScaffold(context, state);
              if (widget.embedded) return scaffold;
              // Leaving with verified items is vetoed until the packer
              // confirms — an accidental swipe must never abandon a
              // half-packed order and its lock silently.
              final canLeave =
                  _leaveConfirmed ||
                  state.verifiedCount == 0 ||
                  state.shouldPop ||
                  state.packed;
              return PopScope(
                canPop: canLeave,
                onPopInvokedWithResult: (didPop, _) async {
                  if (didPop) {
                    // Back releases the lock (failure ignored).
                    unawaited(_cubit.releaseLock());
                    return;
                  }
                  // Capture the navigator before the async gap — no
                  // BuildContext use after an await.
                  final navigator = Navigator.of(context);
                  final strings = context.strings;
                  final leave = await showDialog<bool>(
                    context: context,
                    builder: (dialogContext) => AlertDialog(
                      title: Text(strings.leaveWithoutPackingTitle()),
                      content: Text(
                        strings.leaveWithoutPackingBody(
                          state.verifiedCount,
                          state.totalCount,
                        ),
                      ),
                      actions: [
                        TextButton(
                          onPressed: () =>
                              Navigator.of(dialogContext).pop(false),
                          child: Text(strings.stay),
                        ),
                        TextButton(
                          onPressed: () =>
                              Navigator.of(dialogContext).pop(true),
                          child: Text(strings.leave),
                        ),
                      ],
                    ),
                  );
                  if (leave != true) return;
                  if (!mounted) return;
                  setState(() => _leaveConfirmed = true);
                  await _cubit.releaseLock();
                  if (mounted) navigator.pop<bool>(false);
                },
                child: scaffold,
              );
            },
          ),
        ),
      ),
    );
  }

  Widget _buildScaffold(BuildContext context, OrderState state) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(
        title: Text(state.order.displayId),
        leading: widget.embedded
            ? IconButton(
                icon: const Icon(Icons.close),
                tooltip: context.strings.closeOrder,
                onPressed: () => unawaited(_requestEmbeddedClose()),
              )
            : null,
        actions: [
          // Sticker entry: the in-hand sticker may be damaged
          // or lost — reprint it any time during packing.
          if (widget.entry == PackEntry.sticker && widget.printer != null)
            IconButton(
              icon: const Icon(Icons.print_outlined, size: 20),
              tooltip: context.strings.reprintSticker,
              onPressed: () => _cubit.reprint(),
            ),
        ],
      ),
      body: BlocBuilder<OrderCubit, OrderState>(
        builder: (context, state) {
                    final order = state.order;
                    return Column(
                      children: [
                        SyncStatusBanner(
                          service: widget.repository.syncService,
                        ),
                        Padding(
                          padding: const EdgeInsets.all(PackingTokens.padding),
                          child: ScanView(
                            orderOpen: true,
                            onOrder: (_) async {},
                            onProduct: (code) => _cubit.scanProduct(code),
                            enableCamera: widget.enableCamera,
                            // Desktop: USB wedge is the scanner; the
                            // 220px camera box starves the item list
                            // at short window heights.
                            compact:
                                MediaQuery.sizeOf(context).width >= 900,
                          ),
                        ),
                        Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: PackingTokens.padding,
                          ),
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  '${order.customerName}'
                                  '${order.customerPhone == null ? '' : ' · ${order.customerPhone}'}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    color: PackingTokens.text(context),
                                  ),
                                ),
                              ),
                              Text(
                                context.strings.verifiedOf(
                                  state.verifiedCount,
                                  state.totalCount,
                                ),
                                style: TextStyle(
                                  fontWeight: FontWeight.bold,
                                  color: state.isAllVerified
                                      ? PackingTokens.success
                                      : PackingTokens.text(context),
                                ),
                              ),
                            ],
                          ),
                        ),
                        // Customer address (packing scope: where the
                        // parcel goes; no prices/payment). Compact,
                        // wraps to 2 lines max for long addresses.
                        if (order.address != null &&
                            order.address!.trim().isNotEmpty) ...[
                          const SizedBox(height: 4),
                          Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: PackingTokens.padding,
                            ),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Icon(
                                  Icons.location_on_outlined,
                                  size: 16,
                                  color: PackingTokens.mutedText(context),
                                ),
                                const SizedBox(width: 4),
                                Expanded(
                                  child: Text(
                                    order.address!,
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 13,
                                      color: PackingTokens.mutedText(
                                        context,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                        const SizedBox(height: PackingTokens.gap),
                        Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: PackingTokens.padding,
                          ),
                          child: SegmentedButton<VerificationMode>(
                            segments: [
                              ButtonSegment(
                                value: strictScanMode,
                                label: Text(context.strings.strictScan),
                              ),
                              ButtonSegment(
                                value: manualAllowedMode,
                                label: Text(context.strings.manual),
                              ),
                            ],
                            selected: {state.verificationMode},
                            onSelectionChanged: (selection) {
                              _cubit.setVerificationMode(selection.first);
                            },
                          ),
                        ),
                        if (state.errorMessage != null)
                          Padding(
                            padding: const EdgeInsets.all(
                              PackingTokens.padding,
                            ),
                            child: Text(
                              state.errorMessage!,
                              style: const TextStyle(
                                color: PackingTokens.danger,
                              ),
                            ),
                          ),
                        if (state.printNotice != null)
                          Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: PackingTokens.padding,
                            ),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    state.printNotice!,
                                    style: const TextStyle(
                                      color: PackingTokens.warning,
                                    ),
                                  ),
                                ),
                                TextButton(
                                  onPressed: _cubit.printer == null
                                      ? null
                                      : () => _cubit.reprint(),
                                  child: Text(context.strings.reprint),
                                ),
                              ],
                            ),
                          ),
                        Expanded(
                          child: ListView.builder(
                            itemCount: order.items.length,
                            itemBuilder: (context, index) {
                              final item = order.items[index];
                              final verified = state.verifiedQty(item.id);
                              final complete = verified >= item.quantity;
                              final highlighted = index == state.currentIndex;
                              return Card(
                                color: highlighted
                                    ? PackingTokens.primary(context)
                                          .withValues(alpha: 0.08)
                                    : PackingTokens.card(context),
                                margin: const EdgeInsets.symmetric(
                                  horizontal: PackingTokens.padding,
                                  vertical: PackingTokens.paddingSmall / 2,
                                ),
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(
                                    PackingTokens.radius,
                                  ),
                                ),
                                child: ListTile(
                                  leading: item.bestImage == null
                                      ? const Icon(Icons.inventory_2_outlined)
                                      : Image.network(
                                          item.bestImage!,
                                          width: 48,
                                          height: 48,
                                          fit: BoxFit.cover,
                                          errorBuilder: (_, _, _) => const Icon(
                                            Icons.inventory_2_outlined,
                                          ),
                                        ),
                                  title: Text(item.productName),
                                  subtitle: Text(
                                    [
                                      if (item.variantName.isNotEmpty)
                                        item.variantName,
                                      if (item.sku != null) context.strings.skuLine(item.sku!),
                                    ].join(' · '),
                                  ),
                                  trailing: Text(
                                    context.strings.qtyOf(
                                      verified,
                                      item.quantity,
                                    ),
                                    style: TextStyle(
                                      fontWeight: FontWeight.bold,
                                      color: complete
                                          ? PackingTokens.success
                                          : PackingTokens.text(context),
                                    ),
                                  ),
                                  // Tap-to-verify: blocked in Strict Scan,
                                  // allowed in Manual (toggle back to 0).
                                  onTap: () => _cubit.tapVerify(item),
                                ),
                              );
                            },
                          ),
                        ),
                        Padding(
                          padding: const EdgeInsets.all(PackingTokens.padding),
                          child: Row(
                            children: [
                              Expanded(
                                child: SizedBox(
                                  height: PackingTokens.buttonHeight,
                                  child: OutlinedButton(
                                    style: OutlinedButton.styleFrom(
                                      foregroundColor: PackingTokens.warning,
                                      side: const BorderSide(
                                        color: PackingTokens.warning,
                                      ),
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(
                                          PackingTokens.radius,
                                        ),
                                      ),
                                    ),
                                    onPressed: state.isHolding
                                        ? null
                                        : _onHoldPressed,
                                    child: Text(context.strings.hold),
                                  ),
                                ),
                              ),
                              const SizedBox(width: PackingTokens.gap),
                              Expanded(
                                flex: 2,
                                child: SizedBox(
                                  height: PackingTokens.buttonHeight,
                                  child: ElevatedButton(
                                    style: ElevatedButton.styleFrom(
                                      backgroundColor: PackingTokens.primary(
                                        context,
                                      ),
                                      foregroundColor: Colors.white,
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(
                                          PackingTokens.radius,
                                        ),
                                      ),
                                    ),
                                    // CORE GATING RULE: disabled until all
                                    // items are verified (server enforces it
                                    // too when scan events exist).
                                    onPressed:
                                        state.isAllVerified && !state.isPacking
                                        ? () => _cubit.pack()
                                        : null,
                                    child: state.isPacking
                                        ? const EcoMateLoader(
                                            size: EcoMateLoader.small,
                                            white: true,
                                          )
                                        : Text(context.strings.pack),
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
              );
 }
}
