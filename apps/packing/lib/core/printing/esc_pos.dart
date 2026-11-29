// Pure-Dart ESC/POS byte builder for the EcoMate order sticker.
//
// No Flutter imports: fully unit-testable on the Dart VM. The app owns
// this builder because there is no single canonical ESC/POS package in
// the Flutter ecosystem (research 2026-11-29: `unified_esc_pos_printer` /
// `flutter_receipt_printer` / `printly` — none is the dominant,
// vendor-neutral default), so the bytes are built here and only the
// transports differ per printer type.
//
// Printer assumptions (documented, per printer model — verify against the
// real hardware in the spike, ARCHITECTURE.md §9.3):
// * 58 mm receipt printer, 32 characters per line.
// * Latin-only code page. See [sanitizeEscPosText] for the non-Latin rule.

import 'dart:typed_data';

import 'sticker_printer.dart';

/// ESC/POS command bytes used by [EscPosBuilder].
abstract final class EscPosCommands {
  static const List<int> init = <int>[0x1B, 0x40];
  static const List<int> alignLeft = <int>[0x1B, 0x61, 0x00];
  static const List<int> alignCenter = <int>[0x1B, 0x61, 0x01];
  static const List<int> alignRight = <int>[0x1B, 0x61, 0x02];
  static const List<int> boldOn = <int>[0x1B, 0x45, 0x01];
  static const List<int> boldOff = <int>[0x1B, 0x45, 0x00];
  static const List<int> doubleSize = <int>[0x1D, 0x21, 0x11];
  static const List<int> normalSize = <int>[0x1D, 0x21, 0x00];
  static const List<int> lineFeed = <int>[0x0A];
  static const List<int> cut = <int>[0x1D, 0x56, 0x00];
}

/// Best-effort Bengali → Latin transliteration (common letters only).
///
/// ESC/POS printers in this deployment are Latin-only: they have no
/// Bengali glyphs and no Bengali code page, so Bengali text cannot be
/// printed as-is. The builder transliterates what it recognises
/// (consonants, vowels, vowel signs, digits) and drops the rest
/// (conjunct virama, chandrabindu, etc.) rather than sending bytes the
/// printer would render as garbage. The result is readable enough for a
/// packer to match a name/address; it is NOT a faithful rendering.
/// A printer with a Bengali font / a label printer with image rendering
/// would be needed for true Bengali output.
const Map<String, String> _bengaliTransliteration = <String, String>{
  'অ': 'o', 'আ': 'a', 'ই': 'i', 'ঈ': 'i', 'উ': 'u', 'ঊ': 'u',
  'ঋ': 'ri', 'এ': 'e', 'ঐ': 'oi', 'ও': 'o', 'ঔ': 'ou',
  'ক': 'k', 'খ': 'kh', 'গ': 'g', 'ঘ': 'gh', 'ঙ': 'ng',
  'চ': 'c', 'ছ': 'ch', 'জ': 'j', 'ঝ': 'jh', 'ঞ': 'n',
  'ট': 't', 'ঠ': 'th', 'ড': 'd', 'ঢ': 'dh', 'ণ': 'n',
  'ত': 't', 'থ': 'th', 'দ': 'd', 'ধ': 'dh', 'ন': 'n',
  'প': 'p', 'ফ': 'f', 'ব': 'b', 'ভ': 'bh', 'ম': 'm',
  'য': 'y', 'র': 'r', 'ল': 'l', 'শ': 'sh', 'ষ': 'sh', 'স': 's',
  'হ': 'h', 'ড়': 'r', 'ঢ়': 'rh', 'য়': 'y',
  'া': 'a', 'ি': 'i', 'ী': 'i', 'ু': 'u', 'ূ': 'u',
  'ৃ': 'ri', 'ে': 'e', 'ৈ': 'oi', 'ো': 'o', 'ৌ': 'ou',
  'ং': 'ng', 'ঃ': 'h', 'ঁ': '',
  '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4',
  '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9',
};

/// Latin-1 accented letters folded to plain ASCII.
const Map<String, String> _accentFold = <String, String>{
  'à': 'a', 'á': 'a', 'â': 'a', 'ã': 'a', 'ä': 'a', 'å': 'a',
  'è': 'e', 'é': 'e', 'ê': 'e', 'ë': 'e',
  'ì': 'i', 'í': 'i', 'î': 'i', 'ï': 'i',
  'ò': 'o', 'ó': 'o', 'ô': 'o', 'õ': 'o', 'ö': 'o',
  'ù': 'u', 'ú': 'u', 'û': 'u', 'ü': 'u',
  'ý': 'y', 'ÿ': 'y', 'ñ': 'n', 'ç': 'c',
  'À': 'A', 'Á': 'A', 'Â': 'A', 'Ã': 'A', 'Ä': 'A', 'Å': 'A',
  'È': 'E', 'É': 'E', 'Ê': 'E', 'Ë': 'E',
  'Ì': 'I', 'Í': 'I', 'Î': 'I', 'Ï': 'I',
  'Ò': 'O', 'Ó': 'O', 'Ô': 'O', 'Õ': 'O', 'Ö': 'O',
  'Ù': 'U', 'Ú': 'U', 'Û': 'U', 'Ü': 'U',
  'Ý': 'Y', 'Ñ': 'N', 'Ç': 'C',
  'ß': 'ss', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE',
  'ø': 'o', 'Ø': 'O', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D',
};

/// Makes [input] safe for a Latin-only ESC/POS printer: ASCII printable
/// characters pass through, accented Latin folds to ASCII, recognised
/// Bengali transliterates (best-effort, see [_bengaliTransliteration]),
/// and anything else is dropped. The result contains only bytes 0x20–0x7E
/// (plus `\n`, handled by the caller).
String sanitizeEscPosText(String input) {
  final buffer = StringBuffer();
  for (final rune in input.runes) {
    final char = String.fromCharCode(rune);
    if (rune >= 0x20 && rune <= 0x7E) {
      buffer.write(char);
    } else if (_accentFold.containsKey(char)) {
      buffer.write(_accentFold[char]);
    } else if (_bengaliTransliteration.containsKey(char)) {
      buffer.write(_bengaliTransliteration[char]);
    }
    // Anything else (unmapped Bengali marks, emoji, other scripts) is
    // omitted rather than sent as garbage.
  }
  return buffer.toString();
}

/// Wraps [text] (already sanitized) to lines of at most [width]
/// characters, breaking on word boundaries where possible.
List<String> wrapText(String text, int width) {
  final words = text.split(' ');
  final lines = <String>[];
  var current = StringBuffer();
  for (final word in words) {
    if (word.isEmpty) {
      continue;
    }
    if (current.isEmpty) {
      // A single word longer than the line is hard-split.
      var rest = word;
      while (rest.length > width) {
        lines.add(rest.substring(0, width));
        rest = rest.substring(width);
      }
      current.write(rest);
    } else if (current.length + 1 + word.length <= width) {
      current.write(' ');
      current.write(word);
    } else {
      lines.add(current.toString());
      current = StringBuffer();
      var rest = word;
      while (rest.length > width) {
        lines.add(rest.substring(0, width));
        rest = rest.substring(width);
      }
      current.write(rest);
    }
  }
  if (current.isNotEmpty) {
    lines.add(current.toString());
  }
  return lines;
}

/// Builds ESC/POS byte sequences for the order sticker.
///
/// Usage: create a builder, call the commands in order, then [build].
/// [buildSticker] and [buildTestPrint] are the two canned documents.
class EscPosBuilder {
  EscPosBuilder({this.lineWidth = 32});

  /// Characters per line (32 for a 58 mm printer).
  final int lineWidth;

  final BytesBuilder _bytes = BytesBuilder();

  /// ESC @ — reset the printer. Always the first command.
  EscPosBuilder init() {
    _bytes.add(EscPosCommands.init);
    return this;
  }

  EscPosBuilder alignCenter() {
    _bytes.add(EscPosCommands.alignCenter);
    return this;
  }

  EscPosBuilder alignLeft() {
    _bytes.add(EscPosCommands.alignLeft);
    return this;
  }

  /// Writes [text] (sanitized + wrapped) followed by a line feed.
  /// [bold] and [doubleSize] apply only to this line.
  EscPosBuilder text(
    String text, {
    bool bold = false,
    bool doubleSize = false,
  }) {
    final clean = sanitizeEscPosText(text);
    final effectiveWidth = doubleSize ? lineWidth ~/ 2 : lineWidth;
    if (bold) {
      _bytes.add(EscPosCommands.boldOn);
    }
    if (doubleSize) {
      _bytes.add(EscPosCommands.doubleSize);
    }
    for (final line in wrapText(clean, effectiveWidth)) {
      _bytes.add(line.codeUnits);
      _bytes.add(EscPosCommands.lineFeed);
    }
    if (doubleSize) {
      _bytes.add(EscPosCommands.normalSize);
    }
    if (bold) {
      _bytes.add(EscPosCommands.boldOff);
    }
    return this;
  }

  /// A full-width divider line of `-`.
  EscPosBuilder divider() {
    _bytes.add(List<int>.filled(lineWidth, 0x2D));
    _bytes.add(EscPosCommands.lineFeed);
    return this;
  }

  /// A single blank line.
  EscPosBuilder lineFeed() {
    _bytes.add(EscPosCommands.lineFeed);
    return this;
  }

  /// Feed [n] blank lines (ESC d n).
  EscPosBuilder feed(int n) {
    _bytes.add(<int>[0x1B, 0x64, n.clamp(0, 255)]);
    return this;
  }

  /// Full cut (GS V 0). Always the last command.
  EscPosBuilder cut() {
    _bytes.add(EscPosCommands.cut);
    return this;
  }

  /// The finished byte sequence.
  Uint8List build() => _bytes.toBytes();

  /// Builds the order sticker for [data]:
  /// display id big + bold centered, customer name + phone, divider,
  /// one line per item `qty x name (variant) [SKU]`, payment option,
  /// wrapped address lines, `Thank you` footer, then cut.
  /// Nullable fields ([OrderStickerData.customerPhone],
  /// [OrderStickerData.paymentOption], [OrderStickerData.address]) and
  /// a null item SKU are omitted — the sticker never prints "null".
  Uint8List buildSticker(OrderStickerData data) {
    init();
    alignCenter();
    text(data.displayId, bold: true, doubleSize: true);
    lineFeed();
    text(data.customerName, bold: true);
    final phone = data.customerPhone;
    if (phone != null && phone.isNotEmpty) {
      text(phone);
    }
    alignLeft();
    divider();
    for (final item in data.items) {
      final variant = item.variant.isEmpty ? '' : ' (${item.variant})';
      final sku = item.sku == null || item.sku!.isEmpty
          ? ''
          : ' [${item.sku}]';
      text('${item.qty} x ${item.name}$variant$sku');
    }
    divider();
    final paymentOption = data.paymentOption;
    if (paymentOption != null && paymentOption.isNotEmpty) {
      text(paymentOption);
    }
    final address = data.address;
    if (address != null) {
      for (final line in address.split('\n')) {
        if (line.trim().isEmpty) {
          continue;
        }
        text(line.trim());
      }
    }
    alignCenter();
    lineFeed();
    text('Thank you');
    feed(3);
    cut();
    return build();
  }

  /// A short test page: identifies the app and proves the printer works.
  Uint8List buildTestPrint() {
    init();
    alignCenter();
    text('EcoMate Packing', bold: true, doubleSize: true);
    lineFeed();
    text('Test print');
    text('Printer OK');
    alignLeft();
    divider();
    text('If you can read this,');
    text('the printer is connected.');
    feed(3);
    cut();
    return build();
  }
}
