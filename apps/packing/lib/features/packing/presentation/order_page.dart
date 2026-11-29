/// Order page: pick list + scan view + Pack / Hold.
///
/// The Pack button is DISABLED until [VerifyChecklist.isAllVerified]
/// (the core gating rule — enforced in the UI here AND on the server,
/// which requires `allVerified` when scan events exist). Strict Scan
/// blocks tap-to-verify; Manual allows tap increment (toggle back to 0
/// when full). Default mode is `strict_scan`.
///
/// Back releases the lock (failure ignored). On a successful pack the
/// sticker prints (best effort — packing never blocks on printing) and
/// the page auto-advances to the next queue order; with no next order it
/// returns to the queue.
library;

import 'dart:async';

import 'package:equatable/equatable.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../core/scanning/scan_router.dart';
import '../data/order_sticker.dart';
import '../data/packing_models.dart';
import '../data/packing_repository.dart';
import '../domain/verify_checklist.dart';
import 'hold_sheet.dart';
import 'packing_tokens.dart';
import 'scan_view.dart';

/// `strict_scan` (default) or `manual_allowed` — sent to `markDone`.
typedef VerificationMode = String;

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
  final String? errorMessage;

  int verifiedQty(String itemId) => verified[itemId] ?? 0;

  bool get isAllVerified =>
      order.items.every((item) => verifiedQty(item.id) >= item.quantity);

  int get verifiedCount =>
      order.items.fold(0, (sum, item) => sum + verifiedQty(item.id));

  int get totalCount =>
      order.items.fold(0, (sum, item) => sum + item.quantity);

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
      feedbackKind:
          clearFeedback ? null : (feedbackKind ?? this.feedbackKind),
      feedbackSeq: feedbackSeq ?? this.feedbackSeq,
      printNotice:
          clearPrintNotice ? null : (printNotice ?? this.printNotice),
      shouldPop: shouldPop ?? this.shouldPop,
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
        errorMessage,
      ];
}

class OrderCubit extends Cubit<OrderState> {
  OrderCubit({
    required this.repository,
    required QueueItem order,
    this.printer,
  })  : _checklist = VerifyChecklist(),
        super(OrderState(order: order));

  final PackingRepository repository;

  /// Injected sticker printer; null when no printer is paired — packing
  /// still succeeds, with a "print from Printer settings" notice.
  final StickerPrinter? printer;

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
        feedback: mode == strictScanMode
            ? 'Verification mode set to: Strict Scan'
            : 'Verification mode set to: Manual',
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
            feedback:
                'Wrong Product! SKU "$code" does not belong to this order!',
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
            feedback: 'Scanned product is not on this order.',
            feedbackKind: OrderFeedbackKind.warning,
            feedbackSeq: state.feedbackSeq + 1,
          ),
        );
        return;
      }
      if (result.alreadyComplete) {
        emit(
          state.copyWith(
            feedback:
                'Product "${item.productName}" is already fully verified.',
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
          feedback: 'Verified ${item.productName}',
          feedbackKind: OrderFeedbackKind.scanned,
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
          errorMessage: error.message,
          feedback: error.message,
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
          feedback:
              'Strict Scan Mode is enabled. Scan the product barcode/SKU to verify.',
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
  Future<void> pack() async {
    if (!state.isAllVerified || state.isPacking) return;
    emit(state.copyWith(isPacking: true, clearError: true));
    final order = state.order;
    try {
      await repository.markDone(order.id, state.verificationMode);
      _checklist.clear();
      _lockReleased = true;

      // Print the sticker — best effort, never blocks the pack.
      String? printNotice;
      if (printer != null) {
        try {
          await printer!.printSticker(orderStickerDataFromQueueItem(order));
        } catch (_) {
          printNotice = 'Packed — print from Printer settings';
        }
      } else {
        printNotice = 'Packed — print from Printer settings';
      }

      // Auto-advance to the next queue order; if none, back to queue.
      final next = await _openNextOrder(excludingId: order.id);
      if (next == null) {
        emit(
          state.copyWith(
            isPacking: false,
            verified: const {},
            printNotice: printNotice,
            shouldPop: true,
          ),
        );
        return;
      }
      emit(
        OrderState(
          order: next,
          printNotice: printNotice,
          feedback: printNotice == null
              ? 'Packed ${order.displayId}'
              : null,
          feedbackKind: printNotice == null
              ? OrderFeedbackKind.info
              : null,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    } on ApiException catch (error) {
      emit(
        state.copyWith(
          isPacking: false,
          errorMessage: error.message,
        ),
      );
    }
  }

  /// Reprint the sticker for the current order (from the print notice).
  Future<void> reprint() async {
    final printer = this.printer;
    if (printer == null) return;
    try {
      await printer.printSticker(
        orderStickerDataFromQueueItem(state.order),
      );
      emit(state.copyWith(clearPrintNotice: true));
    } catch (_) {
      emit(
        state.copyWith(
          printNotice: 'Packed — print from Printer settings',
        ),
      );
    }
  }

  /// Hold. Clears the checklist; the page pops back to the queue.
  Future<void> hold(String reason, String? notes) async {
    if (state.isHolding) return;
    emit(state.copyWith(isHolding: true, clearError: true));
    try {
      await repository.markHold(state.order.id, reason, notes);
      _checklist.clear();
      _lockReleased = true;
      emit(
        state.copyWith(
          isHolding: false,
          verified: const {},
          shouldPop: true,
          feedback: 'Order placed on hold.',
          feedbackKind: OrderFeedbackKind.info,
          feedbackSeq: state.feedbackSeq + 1,
        ),
      );
    } on ApiException catch (error) {
      emit(
        state.copyWith(
          isHolding: false,
          errorMessage: error.message,
        ),
      );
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
  });

  final QueueItem order;
  final PackingRepository repository;
  final StickerPrinter? printer;

  /// False in widget tests — renders the manual input only, no camera.
  final bool enableCamera;

  @override
  State<OrderPage> createState() => _OrderPageState();
}

class _OrderPageState extends State<OrderPage> {
  late final OrderCubit _cubit;
  final MismatchToastGate _toastGate = MismatchToastGate();

  @override
  void initState() {
    super.initState();
    _cubit = OrderCubit(
      repository: widget.repository,
      order: widget.order,
      printer: widget.printer,
    );
  }

  @override
  void dispose() {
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
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(message)),
        );
      case OrderFeedbackKind.info:
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(message)),
        );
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

  @override
  Widget build(BuildContext context) {
    return BlocProvider.value(
      value: _cubit,
      child: BlocListener<OrderCubit, OrderState>(
        listenWhen: (previous, current) =>
            current.feedbackSeq != previous.feedbackSeq ||
            current.shouldPop != previous.shouldPop,
        listener: (context, state) {
          if (state.feedback != null) _showFeedback(context, state);
          if (state.shouldPop && mounted) {
            if (state.printNotice != null) {
              ScaffoldMessenger.of(context).showSnackBar(
                SnackBar(content: Text(state.printNotice!)),
              );
            }
            Navigator.of(context).pop();
          }
        },
        child: PopScope(
          canPop: true,
          onPopInvokedWithResult: (didPop, _) {
            if (didPop) {
              // Back releases the lock (failure ignored).
              unawaited(_cubit.releaseLock());
            }
          },
          child: Scaffold(
            backgroundColor: PackingTokens.background(context),
            appBar: AppBar(
              title: BlocBuilder<OrderCubit, OrderState>(
                builder: (context, state) => Text(state.order.displayId),
              ),
            ),
            body: BlocBuilder<OrderCubit, OrderState>(
              builder: (context, state) {
                final order = state.order;
                return Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.all(PackingTokens.padding),
                      child: ScanView(
                        orderOpen: true,
                        onOrder: (_) async {},
                        onProduct: (code) => _cubit.scanProduct(code),
                        enableCamera: widget.enableCamera,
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
                              style: TextStyle(
                                color: PackingTokens.text(context),
                              ),
                            ),
                          ),
                          Text(
                            '${state.verifiedCount}/${state.totalCount} verified',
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
                    const SizedBox(height: PackingTokens.gap),
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: PackingTokens.padding,
                      ),
                      child: SegmentedButton<VerificationMode>(
                        segments: const [
                          ButtonSegment(
                            value: strictScanMode,
                            label: Text('Strict Scan'),
                          ),
                          ButtonSegment(
                            value: manualAllowedMode,
                            label: Text('Manual'),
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
                        padding: const EdgeInsets.all(PackingTokens.padding),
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
                              child: const Text('Reprint'),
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
                                ? PackingTokens.primary(context).withValues(
                                    alpha: 0.08,
                                  )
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
                                  if (item.sku != null) 'SKU: ${item.sku}',
                                ].join(' · '),
                              ),
                              trailing: Text(
                                '$verified/${item.quantity}',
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
                                child: const Text('Hold'),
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
                                  backgroundColor:
                                      PackingTokens.primary(context),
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
                                onPressed: state.isAllVerified &&
                                        !state.isPacking
                                    ? () => _cubit.pack()
                                    : null,
                                child: state.isPacking
                                    ? const SizedBox(
                                        width: 20,
                                        height: 20,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                          color: Colors.white,
                                        ),
                                      )
                                    : const Text('Pack'),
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
      ),
    );
  }
}
