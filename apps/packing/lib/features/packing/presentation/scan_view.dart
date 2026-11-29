/// Camera scan view: `mobile_scanner` camera + manual SKU input as the
/// secondary path. Scans route through [routePackingScan]; order-reference
/// leaks are ignored silently by the router, never a wrong-SKU error.
///
/// The camera session is owned here: the controller stops on dispose so
/// navigation away never leaves the camera running. In tests pass
/// [enableCamera] false to render the manual path only (no camera).
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:vibration/vibration.dart';

import '../../../core/scanning/scan_router.dart';
import 'packing_tokens.dart';

/// Wrong-SKU feedback (admin: red toast + vibrate `[150,100,150]`).
/// The caller gates the toast with [MismatchToastGate]; this only vibrates.
Future<void> wrongSkuVibrate() async {
  try {
    await Vibration.vibrate(pattern: const [150, 100, 150]);
  } catch (_) {
    // Vibration unavailable — the visual feedback still shows.
  }
}

/// Success feedback (admin: vibrate 100).
Future<void> successVibrate() async {
  try {
    await Vibration.vibrate(duration: 100);
  } catch (_) {
    // Vibration unavailable — ignore.
  }
}

/// Camera + manual scan input for one order.
///
/// [orderOpen] is true while an order is open (item step); false on the
/// order step. [onOrder] opens the scanned/typed order; [onProduct]
/// verifies one unit of the scanned product.
class ScanView extends StatefulWidget {
  const ScanView({
    super.key,
    required this.orderOpen,
    required this.onOrder,
    required this.onProduct,
    this.enableCamera = true,
  });

  final bool orderOpen;
  final Future<void> Function(String code) onOrder;
  final Future<void> Function(String code) onProduct;

  /// False in widget tests — renders the manual input only, no camera.
  final bool enableCamera;

  @override
  State<ScanView> createState() => _ScanViewState();
}

class _ScanViewState extends State<ScanView> {
  MobileScannerController? _controller;
  final TextEditingController _manualController = TextEditingController();

  // The camera decodes the same code many times a second while it stays
  // in view; ignore repeats of the same value inside this window. The
  // admin's camera session re-arms only after the value leaves the view —
  // this is the same rule, expressed as a time window.
  static const Duration _repeatWindow = Duration(milliseconds: 1200);
  String? _lastValue;
  DateTime? _lastAt;

  @override
  void initState() {
    super.initState();
    if (widget.enableCamera) {
      _controller = MobileScannerController();
    }
  }

  @override
  void dispose() {
    // Stop the camera session on navigation away — never leave it running.
    _controller?.stop();
    _controller?.dispose();
    _manualController.dispose();
    super.dispose();
  }

  Future<void> _handleRaw(String raw) async {
    final value = raw.trim();
    if (value.isEmpty) return;
    final now = DateTime.now();
    if (_lastValue == value &&
        _lastAt != null &&
        now.difference(_lastAt!) < _repeatWindow) {
      return;
    }
    _lastValue = value;
    _lastAt = now;
    await routePackingScan(
      value,
      orderOpen: widget.orderOpen,
      onOrder: widget.onOrder,
      onProduct: widget.onProduct,
    );
  }

  void _handleDetect(BarcodeCapture capture) {
    for (final barcode in capture.barcodes) {
      final raw = barcode.rawValue;
      if (raw != null && raw.isNotEmpty) {
        // Fire and forget per decode; the repeat window dedupes the burst.
        unawaited(_handleRaw(raw));
        return;
      }
    }
  }

  Future<void> _submitManual() async {
    final value = _manualController.text.trim();
    if (value.isEmpty) return;
    _manualController.clear();
    await _handleRaw(value);
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (widget.enableCamera && _controller != null)
          SizedBox(
            height: 220,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(PackingTokens.radius),
              child: MobileScanner(
                controller: _controller,
                onDetect: _handleDetect,
              ),
            ),
          )
        else
          Container(
            height: 48,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: PackingTokens.card(context),
              borderRadius: BorderRadius.circular(PackingTokens.radius),
              border: Border.all(color: PackingTokens.border(context)),
            ),
            child: Text(
              'Camera off — type the SKU below',
              style: TextStyle(color: PackingTokens.mutedText(context)),
            ),
          ),
        const SizedBox(height: PackingTokens.gap),
        Row(
          children: [
            Expanded(
              child: SizedBox(
                height: PackingTokens.fieldHeight,
                child: TextField(
                  controller: _manualController,
                  style: const TextStyle(
                    fontSize: PackingTokens.fieldFontSize,
                  ),
                  decoration: InputDecoration(
                    hintText: widget.orderOpen
                        ? 'Type SKU manually'
                        : 'Type order ID manually',
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: PackingTokens.padding,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(
                        PackingTokens.radius,
                      ),
                    ),
                  ),
                  textInputAction: TextInputAction.done,
                  onSubmitted: (_) => _submitManual(),
                ),
              ),
            ),
            const SizedBox(width: PackingTokens.gap),
            SizedBox(
              height: PackingTokens.scanButtonHeight,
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
                onPressed: _submitManual,
                child: const Text('Scan'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}
