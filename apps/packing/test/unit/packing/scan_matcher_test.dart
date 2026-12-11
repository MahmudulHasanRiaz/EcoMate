import 'package:ecomate_packing/core/scanning/scan_matcher.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('extractOrderReference', () {
    test('plain ORD id, upper-cased', () {
      expect(extractOrderReference('ORD-261129-0001'), 'ORD-261129-0001');
    });

    test('lowercase id is upper-cased', () {
      expect(extractOrderReference('ord-261129-0001'), 'ORD-261129-0001');
    });

    test('RTN id', () {
      expect(extractOrderReference('RTN-261129-0002'), 'RTN-261129-0002');
    });

    test('trims surrounding whitespace', () {
      expect(
        extractOrderReference('  ORD-261129-0001  '),
        'ORD-261129-0001',
      );
    });

    test('empty and non-order values return null', () {
      expect(extractOrderReference(''), isNull);
      expect(extractOrderReference('   '), isNull);
      expect(extractOrderReference('SKU-123'), isNull);
      expect(extractOrderReference('ORD-123'), isNull);
      expect(extractOrderReference('ORD-261129-000'), isNull);
    });

    test('order URL path segment', () {
      expect(
        extractOrderReference(
          'https://www.avelto.bd/orders/ORD-261021-0023',
        ),
        'ORD-261021-0023',
      );
    });

    test('order URL query param id', () {
      expect(
        extractOrderReference('https://shop.example/orders?id=ORD-261021-0023'),
        'ORD-261021-0023',
      );
    });

    test('order URL query params displayId / orderId / order', () {
      expect(
        extractOrderReference(
          'https://shop.example/x?displayId=ord-261021-0023',
        ),
        'ORD-261021-0023',
      );
      expect(
        extractOrderReference(
          'https://shop.example/x?orderId=RTN-261021-0007',
        ),
        'RTN-261021-0007',
      );
      expect(
        extractOrderReference(
          'https://shop.example/x?order=ORD-261021-0009',
        ),
        'ORD-261021-0009',
      );
    });

    test('URL without an order reference returns null', () {
      expect(
        extractOrderReference('https://shop.example/products/123'),
        isNull,
      );
      expect(
        extractOrderReference('https://shop.example/x?id=SKU-1'),
        isNull,
      );
    });

    test('non-URL, non-id value returns null', () {
      expect(extractOrderReference('not a url at all'), isNull);
    });
  });

  group('isOrderReference', () {
    test('true for ids and order URLs, false otherwise', () {
      expect(isOrderReference('ORD-261129-0001'), isTrue);
      expect(
        isOrderReference('https://shop.example/orders/ORD-261129-0001'),
        isTrue,
      );
      expect(isOrderReference('SKU-A'), isFalse);
      expect(isOrderReference(''), isFalse);
    });
  });

  group('matchesSku', () {
    test('case-insensitive equality', () {
      expect(matchesSku('ABC-123', 'abc-123'), isTrue);
      expect(matchesSku('abc-123', 'ABC-123'), isTrue);
      expect(matchesSku('SKU-A', 'SKU-A'), isTrue);
    });

    test('different SKUs do not match', () {
      expect(matchesSku('SKU-A', 'SKU-B'), isFalse);
    });

    test('null-safe', () {
      expect(matchesSku(null, 'SKU-A'), isFalse);
      expect(matchesSku('SKU-A', null), isFalse);
      expect(matchesSku(null, null), isFalse);
    });

    test('blank values do not match', () {
      expect(matchesSku('', 'SKU-A'), isFalse);
      expect(matchesSku('SKU-A', '  '), isFalse);
    });
  });
}
