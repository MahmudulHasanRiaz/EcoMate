/// Hold bottom sheet — mirrors the admin `HoldModal`: a 6-reason grid
/// (2 cols), optional notes, Confirm Hold disabled until a reason is
/// chosen. On confirm the caller runs `markHold`, clears the checklist
/// and returns to the queue.
library;

import 'package:material_ui/material_ui.dart';

import '../../../core/l10n/app_strings.dart';

import '../domain/hold_reasons.dart';
import 'packing_tokens.dart';

/// Result of a confirmed hold.
class HoldSubmission {
  const HoldSubmission({required this.reason, this.notes});

  final String reason;
  final String? notes;
}

/// Shows the hold sheet. Returns the submission, or null when dismissed.
Future<HoldSubmission?> showHoldSheet(
  BuildContext context, {
  required String displayId,
}) {
  return showModalBottomSheet<HoldSubmission>(
    context: context,
    isScrollControlled: true,
    // Desktop: cap width so the reason grid stays compact and
    // Confirm stays on screen at short window heights.
    constraints: const BoxConstraints(maxWidth: 560),
    backgroundColor: PackingTokens.card(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(6)),
    ),
    builder: (context) => HoldSheet(displayId: displayId),
  );
}

class HoldSheet extends StatefulWidget {
  const HoldSheet({super.key, required this.displayId});

  final String displayId;

  @override
  State<HoldSheet> createState() => _HoldSheetState();
}

class _HoldSheetState extends State<HoldSheet> {
  String? _reason;
  final TextEditingController _notesController = TextEditingController();

  @override
  void dispose() {
    _notesController.dispose();
    super.dispose();
  }

  void _confirm() {
    final reason = _reason;
    if (reason == null) return;
    final notes = _notesController.text.trim();
    Navigator.of(context).pop(
      HoldSubmission(reason: reason, notes: notes.isEmpty ? null : notes),
    );
  }

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    return SingleChildScrollView(
      child: Padding(
        padding: EdgeInsets.only(
          left: PackingTokens.padding,
          right: PackingTokens.padding,
          top: PackingTokens.padding,
          bottom: PackingTokens.padding + bottomInset,
        ),
        child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.warning_amber_rounded),
              const SizedBox(width: PackingTokens.gap),
              Expanded(
                child: Text(
                  context.strings.putOnHoldTitle(widget.displayId),
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
              IconButton(
                icon: const Icon(Icons.close),
                onPressed: () => Navigator.of(context).pop(),
              ),
            ],
          ),
          const SizedBox(height: PackingTokens.gap),
          Text(
            context.strings.selectReason,
            style: TextStyle(
              fontWeight: FontWeight.w600,
              color: PackingTokens.text(context),
            ),
          ),
          const SizedBox(height: PackingTokens.gap),
          GridView.builder(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 2,
              mainAxisSpacing: PackingTokens.gap,
              crossAxisSpacing: PackingTokens.gap,
              mainAxisExtent: 48,
            ),
            itemCount: holdReasons.length,
            itemBuilder: (context, index) {
              final reason = holdReasons[index];
              final selected = _reason == reason;
              return OutlinedButton(
                style: OutlinedButton.styleFrom(
                  backgroundColor: selected
                      ? PackingTokens.warning.withValues(alpha: 0.12)
                      : null,
                  side: BorderSide(
                    color: selected
                        ? PackingTokens.warning
                        : PackingTokens.border(context),
                    width: selected ? 2 : 1,
                  ),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(
                      PackingTokens.radius,
                    ),
                  ),
                ),
                onPressed: () => setState(() => _reason = reason),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        context.strings.holdReasonLabel(reason),
                        style: TextStyle(
                          color: PackingTokens.text(context),
                        ),
                      ),
                    ),
                    if (selected)
                      const Icon(
                        Icons.check,
                        size: 18,
                        color: PackingTokens.warning,
                      ),
                  ],
                ),
              );
            },
          ),
          const SizedBox(height: PackingTokens.padding),
          Text(
            context.strings.notesOptional,
            style: TextStyle(
              fontWeight: FontWeight.w600,
              color: PackingTokens.text(context),
            ),
          ),
          const SizedBox(height: PackingTokens.gap),
          SizedBox(
            child: TextField(
              controller: _notesController,
              maxLines: 3,
              style: const TextStyle(
                fontSize: PackingTokens.fieldFontSize,
              ),
              decoration: InputDecoration(
                hintText: context.strings.notesHint,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(PackingTokens.radius),
                ),
              ),
            ),
          ),
          const SizedBox(height: PackingTokens.padding),
          SizedBox(
            width: double.infinity,
            height: PackingTokens.buttonHeight,
            child: ElevatedButton(
              style: ElevatedButton.styleFrom(
                backgroundColor: PackingTokens.warning,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(PackingTokens.radius),
                ),
              ),
              // Confirm Hold stays disabled until a reason is chosen.
              onPressed: _reason == null ? null : _confirm,
              child: Text(context.strings.confirmHold),
            ),
          ),
        ],
      ),
      ),
    );
  }
}
