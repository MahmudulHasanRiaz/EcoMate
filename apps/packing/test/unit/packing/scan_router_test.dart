import 'package:ecomate_packing/core/scanning/scan_router.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('routePackingScan', () {
    test('empty value is ignored', () async {
      var ordered = 0;
      var produced = 0;
      await routePackingScan(
        '   ',
        orderOpen: false,
        onOrder: (_) async => ordered++,
        onProduct: (_) async => produced++,
      );
      expect(ordered, 0);
      expect(produced, 0);
    });

    test('no order open: plain id goes to the order step', () async {
      var received = '';
      await routePackingScan(
        'ORD-261129-0001',
        orderOpen: false,
        onOrder: (code) async => received = code,
        onProduct: (_) async => fail('must not route to product'),
      );
      expect(received, 'ORD-261129-0001');
    });

    test('no order open: order URL resolves to the order id', () async {
      var received = '';
      await routePackingScan(
        'https://shop.example/orders/ORD-261021-0023',
        orderOpen: false,
        onOrder: (code) async => received = code,
        onProduct: (_) async => fail('must not route to product'),
      );
      expect(received, 'ORD-261021-0023');
    });

    test('no order open: non-order value goes to the order step verbatim',
        () async {
      var received = '';
      await routePackingScan(
        'ORD-261129',
        orderOpen: false,
        onOrder: (code) async => received = code,
        onProduct: (_) async => fail('must not route to product'),
      );
      expect(received, 'ORD-261129');
    });

    test('order open: order reference is ignored silently (leak guard)',
        () async {
      await routePackingScan(
        'ORD-261129-0001',
        orderOpen: true,
        onOrder: (_) async => fail('must not route to order'),
        onProduct: (_) async => fail('must never be a wrong-SKU error'),
      );
      await routePackingScan(
        'https://shop.example/orders/ORD-261129-0001',
        orderOpen: true,
        onOrder: (_) async => fail('must not route to order'),
        onProduct: (_) async => fail('must never be a wrong-SKU error'),
      );
    });

    test('order open: product code goes to the product step', () async {
      var received = '';
      await routePackingScan(
        'SKU-A',
        orderOpen: true,
        onOrder: (_) async => fail('must not route to order'),
        onProduct: (code) async => received = code,
      );
      expect(received, 'SKU-A');
    });
  });

  group('MismatchToastGate', () {
    test('same value toasts at most once per 4 s window', () {
      final gate = MismatchToastGate();
      final now = DateTime(2026, 11, 29, 12, 0, 0);
      expect(gate.shouldToast('SKU-X', now), isTrue);
      expect(gate.shouldToast('SKU-X', now.add(const Duration(seconds: 1))),
          isFalse);
      expect(gate.shouldToast('SKU-X', now.add(const Duration(seconds: 3))),
          isFalse);
      expect(gate.shouldToast('SKU-X', now.add(const Duration(seconds: 4))),
          isTrue);
    });

    test('a different value always gets its own notice', () {
      final gate = MismatchToastGate();
      final now = DateTime(2026, 11, 29, 12, 0, 0);
      expect(gate.shouldToast('SKU-X', now), isTrue);
      expect(gate.shouldToast('SKU-Y', now), isTrue);
    });

    test('reset re-arms the gate', () {
      final gate = MismatchToastGate();
      final now = DateTime(2026, 11, 29, 12, 0, 0);
      expect(gate.shouldToast('SKU-X', now), isTrue);
      expect(gate.shouldToast('SKU-X', now), isFalse);
      gate.reset();
      expect(gate.shouldToast('SKU-X', now), isTrue);
    });
  });
}
