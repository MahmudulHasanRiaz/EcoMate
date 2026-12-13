/// Camera scan view: a real scanner, not "just a camera".
///
/// Full camera preview with an animated viewfinder (corner frame +
/// sweeping laser line), a torch toggle, and a manual code fallback.
/// Scans route through [routePackingScan]; order-reference leaks are
/// ignored silently by the router, never a wrong-SKU error.
///
/// Camera states, all real:
/// - permission denied / camera error → a blocked panel with how to
///   enable the camera (manual entry stays available below);
/// - camera off (`enableCamera: false`, widget tests) → a compact
///   "Camera off" box + manual entry;
/// - paused (the page pushed an order on top) → the camera stops and
///   restarts on resume, so it never runs behind another screen.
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
    this.paused = false,
    this.cameraDenied = false,
    this.large = false,
    this.compact = false,
  });

  final bool orderOpen;
  final Future<void> Function(String code) onOrder;
  final Future<void> Function(String code) onProduct;

  /// False in widget tests — renders the manual input only, no camera.
  final bool enableCamera;

  /// True while another page sits on top — the camera stops and
  /// restarts on resume.
  final bool paused;

  /// Test seam / initial state: render the camera-blocked panel.
  /// In production this is set from the camera error callback.
  final bool cameraDenied;

  /// True on the full-screen scanner page — the camera fills the
  /// available space. False (default) keeps the compact 220px box
  /// used inside the order page.
  final bool large;

  /// Desktop order pane: no camera box (USB wedge + manual row only),
  /// so the item list keeps the height at short window sizes.
  final bool compact;

  @override
  State<ScanView> createState() => _ScanViewState();
}

class _ScanViewState extends State<ScanView>
    with SingleTickerProviderStateMixin {
  MobileScannerController? _controller;
  final TextEditingController _manualController = TextEditingController();
  late final AnimationController _laserController;
  late bool _cameraDenied;
  bool _cameraRunning = false;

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
    _cameraDenied = widget.cameraDenied;
    _laserController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1600),
    );
    // The laser only sweeps while the camera is live. It must NOT
    // repeat when the camera is off or blocked — a forever-ticking
    // animation never settles, which breaks pumpAndSettle in widget
    // tests (and wastes frames in production when only the manual
    // path or the blocked panel shows).
    if (widget.enableCamera && !widget.cameraDenied) {
      _laserController.repeat(reverse: true);
    }
    if (widget.enableCamera && !widget.paused) {
      _controller = MobileScannerController();
      _cameraRunning = true;
    }
  }

  @override
  void didUpdateWidget(ScanView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.cameraDenied != oldWidget.cameraDenied) {
      _cameraDenied = widget.cameraDenied;
      if (_cameraDenied) {
        _laserController.stop();
      } else if (widget.enableCamera) {
        _laserController.repeat(reverse: true);
      }
    }
    if (widget.paused != oldWidget.paused) {
      if (widget.paused) {
        unawaited(_controller?.stop());
        _cameraRunning = false;
      } else if (widget.enableCamera && _controller != null) {
        unawaited(_controller!.start());
        _cameraRunning = true;
      }
    }
  }

  @override
  void dispose() {
    // Stop the camera session on navigation away — never leave it running.
    _laserController.dispose();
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
      // Duplicate scan inside the window — counts once, no second call.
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

  Widget _cameraErrorPanel(BuildContext context, MobileScannerException error) {
    // Report the failure once, after the frame — never setState in build.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !_cameraDenied) {
        setState(() => _cameraDenied = true);
        _laserController.stop();
      }
    });
    return _CameraBlockedPanel(
      isPermissionDenied:
          error.errorCode == MobileScannerErrorCode.permissionDenied,
    );
  }

  Future<void> _submitManual() async {
    final value = _manualController.text.trim();
    if (value.isEmpty) return;
    _manualController.clear();
    await _handleRaw(value);
  }

  @override
  Widget build(BuildContext context) {
    final cameraArea = _buildCameraArea(context);
    final cameraBox = widget.large
        ? Expanded(child: cameraArea)
        : SizedBox(height: 220, child: cameraArea);
    return Column(
      mainAxisSize: widget.large ? MainAxisSize.max : MainAxisSize.min,
      children: [
        if (!widget.compact) ...[
          cameraBox,
          const SizedBox(height: PackingTokens.gap),
        ],
        Row(
          children: [
            Expanded(
              child: SizedBox(
                height: PackingTokens.fieldHeight,
                child: TextField(
                  controller: _manualController,
                  style: const TextStyle(fontSize: PackingTokens.fieldFontSize),
                  decoration: InputDecoration(
                    hintText: widget.orderOpen
                        ? 'Type SKU manually'
                        : 'Type order ID manually',
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: PackingTokens.padding,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(PackingTokens.radius),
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
                    borderRadius: BorderRadius.circular(PackingTokens.radius),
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

  Widget _buildCameraArea(BuildContext context) {
    if (!widget.enableCamera || _controller == null) {
      return Container(
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: PackingTokens.card(context),
          borderRadius: BorderRadius.circular(PackingTokens.radius),
          border: Border.all(color: PackingTokens.border(context)),
        ),
        child: Text(
          'Camera off — type the code below',
          style: TextStyle(color: PackingTokens.mutedText(context)),
        ),
      );
    }
    if (_cameraDenied) {
      return const _CameraBlockedPanel(isPermissionDenied: true);
    }
    return ClipRRect(
      borderRadius: BorderRadius.circular(PackingTokens.radius),
      child: Stack(
        fit: StackFit.expand,
        children: [
          MobileScanner(
            controller: _controller,
            onDetect: _handleDetect,
            errorBuilder: _cameraErrorPanel,
          ),
          // Dim the area outside the viewfinder so the scan zone reads
          // as a real scanner, not a bare camera preview.
          _ViewfinderOverlay(laserAnimation: _laserController),
          if (_cameraRunning)
            Positioned(
              top: 8,
              right: 8,
              child: ValueListenableBuilder<MobileScannerState>(
                valueListenable: _controller!,
                builder: (context, state, _) {
                  final torchOn = state.torchState == TorchState.on;
                  return IconButton(
                    icon: Icon(
                      torchOn ? Icons.flashlight_on : Icons.flashlight_off,
                      color: Colors.white,
                      size: 20,
                    ),
                    tooltip: torchOn ? 'Turn torch off' : 'Turn torch on',
                    style: IconButton.styleFrom(
                      backgroundColor: Colors.black45,
                    ),
                    onPressed: () => unawaited(_controller!.toggleTorch()),
                  );
                },
              ),
            ),
          Positioned(
            bottom: 8,
            left: 0,
            right: 0,
            child: Text(
              widget.orderOpen
                  ? 'Point the camera at a product barcode'
                  : 'Point the camera at an order sticker',
              textAlign: TextAlign.center,
              style: const TextStyle(
                color: Colors.white,
                fontSize: 13,
                shadows: <Shadow>[Shadow(color: Colors.black54, blurRadius: 4)],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Animated viewfinder: corner brackets + a sweeping laser line.
class _ViewfinderOverlay extends StatelessWidget {
  const _ViewfinderOverlay({required this.laserAnimation});

  final Animation<double> laserAnimation;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final size = constraints.maxWidth < constraints.maxHeight
            ? constraints.maxWidth * 0.72
            : constraints.maxHeight * 0.72;
        final left = (constraints.maxWidth - size) / 2;
        final top = (constraints.maxHeight - size) / 2;
        return Stack(
          children: [
            // Dim outside the frame.
            CustomPaint(
              size: Size(constraints.maxWidth, constraints.maxHeight),
              painter: _DimPainter(Rect.fromLTWH(left, top, size, size)),
            ),
            Positioned(
              left: left,
              top: top,
              width: size,
              height: size,
              child: CustomPaint(painter: _CornerPainter()),
            ),
            Positioned(
              left: left + 8,
              top: top,
              width: size - 16,
              height: size,
              child: AnimatedBuilder(
                animation: laserAnimation,
                builder: (context, _) {
                  return Align(
                    alignment: Alignment(0, -1 + 2 * laserAnimation.value),
                    child: Container(
                      height: 2,
                      decoration: BoxDecoration(
                        color: PackingTokens.danger,
                        boxShadow: const [
                          BoxShadow(
                            color: PackingTokens.danger,
                            blurRadius: 6,
                            spreadRadius: 1,
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        );
      },
    );
  }
}

class _DimPainter extends CustomPainter {
  _DimPainter(this.frame);

  final Rect frame;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()..color = Colors.black.withValues(alpha: 0.45);
    final outer = Path()..addRect(Rect.fromLTWH(0, 0, size.width, size.height));
    final inner = Path()..addRect(frame);
    canvas.drawPath(
      Path.combine(PathOperation.difference, outer, inner),
      paint,
    );
  }

  @override
  bool shouldRepaint(_DimPainter oldDelegate) => oldDelegate.frame != frame;
}

class _CornerPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = Colors.white
      ..strokeWidth = 3
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;
    const arm = 28.0;
    final corners = <Offset>[
      const Offset(0, 0),
      Offset(size.width, 0),
      Offset(0, size.height),
      Offset(size.width, size.height),
    ];
    for (final corner in corners) {
      final dx = corner.dx == 0 ? 1.0 : -1.0;
      final dy = corner.dy == 0 ? 1.0 : -1.0;
      final path = Path()
        ..moveTo(corner.dx + dx * arm, corner.dy)
        ..lineTo(corner.dx, corner.dy)
        ..lineTo(corner.dx, corner.dy + dy * arm);
      canvas.drawPath(path, paint);
    }
  }

  @override
  bool shouldRepaint(_CornerPainter oldDelegate) => false;
}

/// Camera blocked / failed: what happened, how to enable it, and the
/// manual path (the field below this panel still works).
class _CameraBlockedPanel extends StatelessWidget {
  const _CameraBlockedPanel({required this.isPermissionDenied});

  final bool isPermissionDenied;

  @override
  Widget build(BuildContext context) {
    return Container(
      alignment: Alignment.center,
      padding: const EdgeInsets.all(PackingTokens.padding),
      decoration: BoxDecoration(
        color: PackingTokens.card(context),
        borderRadius: BorderRadius.circular(PackingTokens.radius),
        border: Border.all(color: PackingTokens.border(context)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(
            Icons.no_photography_outlined,
            size: 32,
            color: PackingTokens.danger,
          ),
          const SizedBox(height: PackingTokens.gap),
          const Text(
            'Camera blocked',
            style: TextStyle(fontWeight: FontWeight.bold),
          ),
          const SizedBox(height: 4),
          Text(
            isPermissionDenied
                ? 'Allow camera access to scan: open Settings, go to Apps, '
                      'tap EcoMate, open Permissions, then turn on Camera. '
                      'You can type the code below until then.'
                : 'The camera could not be started. Check that no other app '
                      'is using it, then try again — or type the code below.',
            textAlign: TextAlign.center,
            style: TextStyle(color: PackingTokens.mutedText(context)),
          ),
        ],
      ),
    );
  }
}
