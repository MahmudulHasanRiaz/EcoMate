import 'package:ecomate_packing/features/packing/domain/hold_reasons.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('hold reasons are exactly the six server-validated strings', () {
    expect(
      holdReasons,
      const [
        'Product Missing',
        'Stock Issue',
        'Damaged Product',
        'Waiting for Approval',
        'Customer Request',
        'Other',
      ],
    );
  });
}
