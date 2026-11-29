import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/features/packing/data/packing_repository.dart';
import 'package:flutter_test/flutter_test.dart';

class _CannedApi implements PackingApi {
  @override
  Future<Map<String, dynamic>> getQueue({String? search}) async => {
        'orders': [
          {
            'id': 'order-1',
            'displayId': 'ORD-261129-0001',
            'customer': {'name': 'Ayesha', 'phone': '01700000000'},
            'items': [
              {
                'id': 'item-1',
                'productId': 'p1',
                'variantId': 'v1',
                'productName': 'Shirt',
                'variantName': 'Red / M',
                'sku': 'SKU-A',
                'quantity': 2,
                'image': null,
                'fallbackImage': null,
                // Prices must be dropped by the mapper — never surfaced.
                'price': 499,
              },
            ],
            'totalItems': 2,
            'packingLock': null,
            'statusName': 'Confirmed',
            'statusColor': '#3B82F6',
            'createdAt': '2026-11-29T09:00:00.000Z',
            // Order total must be dropped too.
            'total': 998,
          },
        ],
        'total': 1,
      };

  @override
  Future<Map<String, dynamic>> openOrder(String id) async =>
      (await getQueue())['orders'][0] as Map<String, dynamic>;

  @override
  Future<Map<String, dynamic>> getOrderDetail(String id) async =>
      openOrder(id);

  @override
  Future<Map<String, dynamic>> checkOrder(String code) async => {
        'exists': true,
        'id': 'order-1',
        'displayId': 'ORD-261129-0001',
        'status': 'Confirmed',
      };

  @override
  Future<Map<String, dynamic>> scanOrder(String id, String code) async => {
        'matched': true,
        'alreadyComplete': false,
        'itemId': 'item-1',
        'productName': 'Shirt',
        'verifiedQty': 1,
        'requiredQty': 2,
        'allVerified': false,
        'code': code,
      };

  @override
  Future<Map<String, dynamic>> markDone(
    String id,
    String verificationMode,
  ) async =>
      {'success': true, 'orderId': id};

  @override
  Future<Map<String, dynamic>> markHold(
    String id,
    String reason,
    String? notes,
  ) async =>
      {'success': true, 'orderId': id, 'reason': reason, 'notes': notes};

  @override
  Future<Map<String, dynamic>> releaseLock(String id) async =>
      {'success': true};

  @override
  Future<Map<String, dynamic>> getStats() async => {
        'packed': 3,
        'held': 1,
        'pending': 5,
      };

  @override
  Future<Map<String, dynamic>> getHistory() async => {
        'history': [
          {
            'id': 'order-9',
            'displayId': 'ORD-261128-0009',
            'statusName': 'Packed',
            'statusColor': '#059669',
            'packerName': 'Rahim',
            'updatedAt': '2026-11-28T18:00:00.000Z',
          },
        ],
      };

  @override
  Future<Map<String, dynamic>> getLoginMethods() async => {
        'login_methods': {'password': true, 'emailOtp': true},
      };
}

void main() {
  final repository = PackingRepository(_CannedApi());

  test('getQueue maps orders + total and drops prices', () async {
    final result = await repository.getQueue();
    expect(result.total, 1);
    expect(result.orders.length, 1);
    final order = result.orders.first;
    expect(order.displayId, 'ORD-261129-0001');
    expect(order.customerName, 'Ayesha');
    expect(order.items.first.productName, 'Shirt');
    expect(order.items.first.sku, 'SKU-A');
    // No price field exists on the model at all — the mapper dropped
    // `price: 499` and the order `total: 998`.
    expect(order.toJson().containsKey('price'), isFalse);
    expect(order.toJson().containsKey('total'), isFalse);
  });

  test('scan maps the server scan result', () async {
    final result = await repository.scan('order-1', 'SKU-A');
    expect(result.matched, isTrue);
    expect(result.itemId, 'item-1');
    expect(result.verifiedQty, 1);
    expect(result.requiredQty, 2);
    expect(result.allVerified, isFalse);
  });

  test('getStats and getHistory map', () async {
    final stats = await repository.getStats();
    expect((stats.packed, stats.held, stats.pending), (3, 1, 5));
    final history = await repository.getHistory();
    expect(history.length, 1);
    expect(history.first.statusName, 'Packed');
  });

  test('checkOrder maps exists/id/displayId/status', () async {
    final check = await repository.checkOrder('ORD-261129-0001');
    expect(check.exists, isTrue);
    expect(check.id, 'order-1');
  });
}
