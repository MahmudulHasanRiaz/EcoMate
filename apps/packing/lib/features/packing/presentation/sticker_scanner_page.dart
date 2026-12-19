/// Sticker-first entry: full-screen scanner that opens an order from
/// its sticker and keeps the camera open afterwards.
///
/// Flow: scan a sticker → the order opens (server lock) → pack it →
/// back here with the camera still open → scan the next sticker. No
/// trip back to the list between orders. A scanned sticker whose order
/// is already packed, unknown, or locked by another packer is an
/// inline error here — never a silent navigation, never a wrong order.
library;

import 'package:material_ui/material_ui.dart';

import '../../../core/api/api_exceptions.dart';
import '../../../core/l10n/app_strings.dart';
import '../../../core/l10n/locale_controller.dart';
import '../../../core/printing/sticker_printer.dart';
import '../data/packing_repository.dart';
import 'order_page.dart';
import 'packing_tokens.dart';
import 'scan_view.dart';

class StickerScannerPage extends StatefulWidget {
  const StickerScannerPage({
    super.key,
    required this.repository,
    this.printer,
    this.enableCamera = true,
  });

  final PackingRepository repository;
  final StickerPrinter? printer;

  /// False in widget tests — the scanner renders manual input only.
  final bool enableCamera;

  @override
  State<StickerScannerPage> createState() => _StickerScannerPageState();
}

class _StickerScannerPageState extends State<StickerScannerPage> {
  /// Inline error for the last failed scan (unknown / already packed /
  /// locked / offline). Null when the last scan opened an order.
  String? _error;

  /// True while an order page sits on top — the camera stops, and
  /// restarts when the order page pops.
  bool _paused = false;

  bool _opening = false;

  Future<void> _openByCode(String code) async {
    final trimmed = code.trim();
    if (trimmed.isEmpty || _opening) return;
    setState(() {
      _opening = true;
      _error = null;
    });
    try {
      final check = await widget.repository.checkOrder(trimmed);
      if (!check.exists || check.id == null) {
        setState(
          () => _error = LocaleController.instance.strings.orderNotFound(
            trimmed,
          ),
        );
        return;
      }
      if (check.status == 'Packed') {
        setState(
          () => _error = LocaleController.instance.strings.orderAlreadyPacked(
            trimmed,
          ),
        );
        return;
      }
      final order = await widget.repository.openOrder(check.id!);
      if (!mounted) return;
      setState(() => _paused = true);
      final packed = await Navigator.of(context).push<bool>(
        MaterialPageRoute<bool>(
          builder: (_) => OrderPage(
            order: order,
            repository: widget.repository,
            printer: widget.printer,
            enableCamera: widget.enableCamera,
            entry: PackEntry.sticker,
          ),
        ),
      );
      if (!mounted) return;
      setState(() => _paused = false);
      if (packed == true) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              LocaleController.instance.strings.packedScanNext(
                order.displayId,
              ),
            ),
          ),
        );
      }
    } on ApiException catch (error) {
      // 409 (locked by another packer) lands here too — the message
      // names the packer, and the page stays on the scanner.
      setState(() => _error = error.localizedMessage);
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(title: Text(context.strings.scanSticker)),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(PackingTokens.padding),
          child: Column(
            children: [
              Expanded(
                child: ScanView(
                  orderOpen: false,
                  onOrder: _openByCode,
                  onProduct: (_) async {},
                  enableCamera: widget.enableCamera,
                  paused: _paused,
                  large: true,
                ),
              ),
              const SizedBox(height: PackingTokens.gap),
              if (_error != null)
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(PackingTokens.padding),
                  decoration: BoxDecoration(
                    color: PackingTokens.danger.withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(PackingTokens.radius),
                  ),
                  child: Row(
                    children: [
                      const Icon(
                        Icons.error_outline,
                        size: 20,
                        color: PackingTokens.danger,
                      ),
                      const SizedBox(width: PackingTokens.gap),
                      Expanded(
                        child: Text(
                          _error!,
                          style: const TextStyle(color: PackingTokens.danger),
                        ),
                      ),
                      IconButton(
                        icon: const Icon(Icons.close, size: 18),
                        tooltip: context.strings.dismiss,
                        onPressed: () => setState(() => _error = null),
                      ),
                    ],
                  ),
                )
              else
                Text(
                  context.strings.scanStickerHint,
                  style: TextStyle(color: PackingTokens.mutedText(context)),
                  textAlign: TextAlign.center,
                ),
            ],
          ),
        ),
      ),
    );
  }
}
