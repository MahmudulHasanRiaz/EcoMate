import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/domain/verify_checklist.dart';
import 'package:flutter_test/flutter_test.dart';

QueueItemProduct item(String id, int qty) => QueueItemProduct(
      id: id,
      productId: 'prod-$id',
      variantId: 'var-$id',
      productName: 'Product $id',
      variantName: '',
      sku: 'SKU-$id',
      quantity: qty,
    );

void main() {
  group('VerifyChecklist', () {
    test('verifyOne increments and caps at quantity', () {
      final checklist = VerifyChecklist();
      final one = item('a', 2);
      expect(checklist.verifyOne(one), 1);
      expect(checklist.verifyOne(one), 2);
      expect(checklist.verifyOne(one), 2, reason: 'capped at quantity');
      expect(checklist.verifiedQty('a'), 2);
      expect(checklist.isItemComplete(one), isTrue);
    });

    test('setVerified clamps to 0..quantity', () {
      final checklist = VerifyChecklist();
      final one = item('a', 2);
      checklist.setVerified('a', 5, quantity: one.quantity);
      expect(checklist.verifiedQty('a'), 2);
      checklist.setVerified('a', -3, quantity: one.quantity);
      expect(checklist.verifiedQty('a'), 0);
      checklist.setVerified('a', 1);
      expect(checklist.verifiedQty('a'), 1);
    });

    test('isAllVerified gates the pack: false until every item is full',
        () {
      final checklist = VerifyChecklist();
      final items = [item('a', 1), item('b', 2)];
      expect(checklist.isAllVerified(items), isFalse);
      checklist.verifyOne(items[0]);
      expect(checklist.isAllVerified(items), isFalse);
      checklist.verifyOne(items[1]);
      expect(checklist.isAllVerified(items), isFalse);
      checklist.verifyOne(items[1]);
      expect(checklist.isAllVerified(items), isTrue);
    });

    test('verifiedCount / totalCount', () {
      final checklist = VerifyChecklist();
      final items = [item('a', 1), item('b', 2)];
      expect(checklist.totalCount(items), 3);
      expect(checklist.verifiedCount(items), 0);
      checklist.verifyOne(items[1]);
      expect(checklist.verifiedCount(items), 1);
    });

    test('clear drops all progress', () {
      final checklist = VerifyChecklist();
      final items = [item('a', 1)];
      checklist.verifyOne(items[0]);
      expect(checklist.isAllVerified(items), isTrue);
      checklist.clear();
      expect(checklist.isAllVerified(items), isFalse);
      expect(checklist.verifiedQty('a'), 0);
    });

    test('toMap / fromMap round-trip (persistence)', () {
      final checklist = VerifyChecklist();
      checklist.verifyOne(item('a', 2));
      checklist.verifyOne(item('a', 2));
      checklist.verifyOne(item('b', 1));
      final restored = VerifyChecklist.fromMap(checklist.toMap());
      expect(restored.verifiedQty('a'), 2);
      expect(restored.verifiedQty('b'), 1);
      expect(restored.toMap(), {'a': 2, 'b': 1});
    });

    test('unknown item id verifies as 0 / incomplete', () {
      final checklist = VerifyChecklist();
      expect(checklist.verifiedQty('missing'), 0);
      expect(checklist.isItemComplete(item('missing', 1)), isFalse);
    });
  });
}
