// Unit tests for the ESC/POS byte builder (pure Dart — no Flutter
// hardware, no platform channels).

import 'package:ecomate_packing/core/printing/esc_pos.dart';
import 'package:ecomate_packing/core/printing/sticker_printer.dart';
import 'package:flutter_test/flutter_test.dart';

const _sample = OrderStickerData(
  displayId: 'ORD-261129-0001',
  customerName: 'Rahim Uddin',
  customerPhone: '+8801712345678',
  items: <StickerItem>[
    StickerItem(name: 'Green Tea', variant: '500g', sku: 'SKU-123', qty: 2),
    StickerItem(name: 'Black Tea', variant: '', sku: 'SKU-456', qty: 1),
  ],
  paymentOption: 'Cash on Delivery',
  address: 'House 12, Road 5, Dhanmondi, Dhaka 1205',
);

/// Decodes the printable part of ESC/POS bytes (control bytes dropped)
/// so assertions can read the sticker text.
String printableText(List<int> bytes) {
  final kept = bytes.where((b) => b >= 0x20 && b <= 0x7E);
  return String.fromCharCodes(kept);
}

bool startsWith(List<int> bytes, List<int> prefix) {
  if (bytes.length < prefix.length) {
    return false;
  }
  for (var i = 0; i < prefix.length; i++) {
    if (bytes[i] != prefix[i]) {
      return false;
    }
  }
  return true;
}

bool endsWith(List<int> bytes, List<int> suffix) {
  if (bytes.length < suffix.length) {
    return false;
  }
  final offset = bytes.length - suffix.length;
  for (var i = 0; i < suffix.length; i++) {
    if (bytes[offset + i] != suffix[i]) {
      return false;
    }
  }
  return true;
}

void main() {
  group('EscPosBuilder basics', () {
    test('init sequence is the first command', () {
      final bytes = EscPosBuilder().init().build();
      expect(startsWith(bytes, EscPosCommands.init), isTrue);
    });

    test('cut is the last command of a sticker', () {
      final bytes = EscPosBuilder().buildSticker(_sample);
      expect(endsWith(bytes, EscPosCommands.cut), isTrue);
    });

    test('text is present in the output', () {
      final bytes = EscPosBuilder().text('Hello printer').build();
      expect(printableText(bytes), contains('Hello printer'));
    });

    test('feed(n) emits ESC d n', () {
      final bytes = EscPosBuilder().feed(3).build();
      expect(bytes, containsAllInOrder(<int>[0x1B, 0x64, 0x03]));
    });

    test('test print contains the app name and a success line', () {
      final bytes = EscPosBuilder().buildTestPrint();
      final text = printableText(bytes);
      expect(text, contains('EcoMate Packing'));
      expect(text, contains('Printer OK'));
      expect(endsWith(bytes, EscPosCommands.cut), isTrue);
    });
  });

  group('buildSticker', () {
    test('order id, customer and phone are present', () {
      final text = printableText(EscPosBuilder().buildSticker(_sample));
      expect(text, contains('ORD-261129-0001'));
      expect(text, contains('Rahim Uddin'));
      expect(text, contains('+8801712345678'));
    });

    test('item lines contain qty, name, variant and SKU', () {
      final text = printableText(EscPosBuilder().buildSticker(_sample));
      expect(text, contains('2 x Green Tea (500g) [SKU-123]'));
      expect(text, contains('1 x Black Tea [SKU-456]'));
    });

    test('payment option and address are present', () {
      final text = printableText(EscPosBuilder().buildSticker(_sample));
      expect(text, contains('Cash on Delivery'));
      expect(text, contains('Dhanmondi'));
    });

    test('footer says Thank you', () {
      final text = printableText(EscPosBuilder().buildSticker(_sample));
      expect(text, contains('Thank you'));
    });

    test('nullable fields are omitted, never printed as "null"', () {
      const minimal = OrderStickerData(
        displayId: 'ORD-261129-0003',
        customerName: 'Walk-in Customer',
        items: <StickerItem>[
          StickerItem(name: 'Green Tea', variant: '', qty: 1),
        ],
      );
      final text = printableText(EscPosBuilder().buildSticker(minimal));
      expect(text, contains('ORD-261129-0003'));
      expect(text, contains('1 x Green Tea'));
      expect(text, isNot(contains('null')));
    });

    test('output is pure printable ASCII (no raw non-Latin bytes)', () {
      final bytes = EscPosBuilder().buildSticker(_sample);
      // Every byte is either a control byte (< 0x20, ESC/POS commands)
      // or printable ASCII (0x20–0x7E). Nothing >= 0x7F may appear.
      expect(bytes.every((b) => b < 0x7F), isTrue);
    });
  });

  group('non-Latin handling', () {
    test('Bengali name transliterates instead of vanishing', () {
      const bengali = OrderStickerData(
        displayId: 'ORD-261129-0002',
        customerName: 'রহিম উদ্দিন',
        customerPhone: '+8801712345678',
        items: <StickerItem>[
          StickerItem(name: 'চা', variant: '', sku: 'SKU-1', qty: 1),
        ],
        paymentOption: 'Cash on Delivery',
        address: 'ঢাকা',
      );
      final bytes = EscPosBuilder().buildSticker(bengali);
      final text = printableText(bytes);
      expect(text, contains('rhim uddin'));
      expect(text, contains('ca')); // চা -> 'ca'
      expect(text, contains('dhaka')); // ঢাকা -> 'dhaka'
      expect(bytes.every((b) => b < 0x7F), isTrue);
    });

    test('accented Latin folds to ASCII', () {
      expect(sanitizeEscPosText('café naïve'), 'cafe naive');
    });

    test('emoji and unmapped scripts are dropped, not garbled', () {
      expect(sanitizeEscPosText('Tea 🍵 time'), 'Tea  time');
      expect(sanitizeEscPosText('Bengali digits ১২৩'), 'Bengali digits 123');
    });
  });

  group('wrapText', () {
    test('no line exceeds the width', () {
      final lines = wrapText(
        'House 12, Road 5, Dhanmondi, Dhaka 1205, Bangladesh',
        32,
      );
      expect(lines.every((line) => line.length <= 32), isTrue);
      expect(lines.join(' '),
          'House 12, Road 5, Dhanmondi, Dhaka 1205, Bangladesh');
    });

    test('a single over-long word is hard-split', () {
      final lines = wrapText('A' * 40, 32);
      expect(lines, <String>['A' * 32, 'A' * 8]);
    });
  });
}
